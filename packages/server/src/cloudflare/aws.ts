import { AwsClient } from "aws4fetch";
import type { MailProvider, OutgoingMessage, SendResult } from "@tsuzuri/core";
import type { IdentityStatus } from "../context.js";
import { sesSendEmailInput } from "../providers/ses.js";

/**
 * Cloudflare Workers から AWS（SES・SQS）を呼ぶ部品。
 * AWS SDK は Node の HTTP を前提にしていて Workers では重いので、fetch と aws4fetch（SigV4 の署名）で直接呼ぶ。
 * 使う API は SES v2 の SendEmail と GetEmailIdentity、SQS の ReceiveMessage と DeleteMessage だけ。
 */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/** fetch を差し替えられるようにする（テスト用） */
type Fetch = (req: Request) => Promise<Response>;

export function awsClient(c: AwsCredentials): AwsClient {
  return new AwsClient({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, region: c.region, retries: 2 });
}

/** AWS のエラー応答を、種類と本文の先頭だけの短いメッセージにする */
async function awsError(api: string, r: Response): Promise<Error & { name: string }> {
  const body = await r.text().catch(() => "");
  let type = r.headers.get("x-amzn-errortype")?.split(":")[0] ?? "";
  let message = body.slice(0, 300);
  try {
    const j = JSON.parse(body) as { __type?: string; message?: string; Message?: string };
    type ||= (j.__type ?? "").split("#").pop() ?? "";
    message = j.message ?? j.Message ?? message;
  } catch {
    // JSON でなければ本文の先頭をそのまま使う
  }
  const e = new Error(`${api} failed (${r.status} ${type}): ${message}`) as Error & { name: string };
  e.name = type || "AwsError";
  return e;
}

export class SesHttpProvider implements MailProvider {
  readonly name = "ses";
  constructor(
    private readonly aws: AwsClient,
    private readonly region: string,
    private readonly configurationSetName: string,
    private readonly doFetch: Fetch = (req) => fetch(req),
  ) {}

  async send(m: OutgoingMessage): Promise<SendResult> {
    const req = await this.aws.sign(`https://email.${this.region}.amazonaws.com/v2/email/outbound-emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sesSendEmailInput(m, this.configurationSetName)),
    });
    const r = await this.doFetch(req);
    if (!r.ok) throw await awsError("SES SendEmail", r);
    const j = (await r.json()) as { MessageId?: string };
    if (!j.MessageId) throw new Error("SES returned no MessageId");
    return { providerMessageId: j.MessageId };
  }
}

/** SES の ID の状態を読む（管理画面の「送信ドメイン」用。読み取り専用） */
export function sesHttpIdentityStatus(
  aws: AwsClient,
  region: string,
  doFetch: Fetch = (req) => fetch(req),
): (domain: string) => Promise<IdentityStatus> {
  return async (domain) => {
    try {
      const req = await aws.sign(`https://email.${region}.amazonaws.com/v2/email/identities/${encodeURIComponent(domain)}`, {
        method: "GET",
      });
      const r = await doFetch(req);
      if (!r.ok) {
        const e = await awsError("SES GetEmailIdentity", r);
        // 無い、または権限が無い（デプロイ前）は、まだ AWS 側に無いのと同じ扱いにする
        if (e.name === "NotFoundException" || e.name === "AccessDeniedException" || r.status === 404) return { found: false };
        return { found: false, error: e.message };
      }
      const j = (await r.json()) as {
        VerifiedForSendingStatus?: boolean;
        DkimAttributes?: { Status?: string; Tokens?: string[] };
        MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string };
      };
      return {
        found: true,
        verified: j.VerifiedForSendingStatus === true,
        ...(j.DkimAttributes?.Status ? { dkimStatus: j.DkimAttributes.Status } : {}),
        dkimTokens: j.DkimAttributes?.Tokens ?? [],
        ...(j.MailFromAttributes?.MailFromDomain ? { mailFromDomain: j.MailFromAttributes.MailFromDomain } : {}),
        ...(j.MailFromAttributes?.MailFromDomainStatus ? { mailFromStatus: j.MailFromAttributes.MailFromDomainStatus } : {}),
      };
    } catch (e) {
      return { found: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}

export interface SqsMessage {
  body: string;
  receiptHandle: string;
}

/** SQS（AWS JSON プロトコル）。SES のバウンス・苦情のキューを取りに行くのに使う */
export class SqsHttp {
  private readonly endpoint: string;
  constructor(
    private readonly aws: AwsClient,
    private readonly queueUrl: string,
    private readonly doFetch: Fetch = (req) => fetch(req),
  ) {
    this.endpoint = new URL(queueUrl).origin + "/";
  }

  private async call<T>(action: string, input: Record<string, unknown>): Promise<T> {
    const req = await this.aws.sign(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `AmazonSQS.${action}` },
      body: JSON.stringify({ QueueUrl: this.queueUrl, ...input }),
    });
    const r = await this.doFetch(req);
    if (!r.ok) throw await awsError(`SQS ${action}`, r);
    return (await r.json()) as T;
  }

  async receive(max = 10): Promise<SqsMessage[]> {
    const j = await this.call<{ Messages?: { Body?: string; ReceiptHandle?: string }[] }>("ReceiveMessage", {
      MaxNumberOfMessages: max,
      WaitTimeSeconds: 0,
    });
    return (j.Messages ?? [])
      .filter((m): m is { Body: string; ReceiptHandle: string } => typeof m.ReceiptHandle === "string")
      .map((m) => ({ body: m.Body ?? "", receiptHandle: m.ReceiptHandle }));
  }

  async delete(receiptHandle: string): Promise<void> {
    await this.call("DeleteMessage", { ReceiptHandle: receiptHandle });
  }
}
