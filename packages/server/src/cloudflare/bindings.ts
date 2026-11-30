/**
 * Cloudflare のバインディングのうち、このアプリが使う部分だけの型。
 * @cloudflare/workers-types を入れると Node の型とぶつかるので、必要な形だけをここに書く。
 * 設定は deploy/cloudflare/wrangler.jsonc、手順は docs/cloudflare.md。
 */

export interface R2ObjectBody {
  body: ReadableStream;
  size: number;
  httpEtag: string;
  httpMetadata?: { contentType?: string };
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream,
    options?: { httpMetadata?: { contentType?: string; contentEncoding?: string } },
  ): Promise<unknown>;
  list(options?: { prefix?: string; cursor?: string; delimiter?: string; limit?: number }): Promise<{
    objects: { key: string }[];
    delimitedPrefixes: string[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Hyperdrive {
  connectionString: string;
}

/** Workers の Rate Limiting バインディング */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface ScheduledController {
  cron: string;
  scheduledTime: number;
}

export interface Env {
  // ---- DB（Supabase）。Hyperdrive を推奨。無ければ DATABASE_URL を直接使う ----
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;

  // ---- 秘密値（wrangler secret put） ----
  TOKEN_SECRET: string;
  /** パスワード＋認証アプリでもログインする場合だけ入れる（scrypt を使うので WORKERS_PLAN=paid のときだけ使う） */
  ADMIN_PASSWORD_HASH?: string;
  ADMIN_TOTP_SECRET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;

  // ---- 通常の設定（wrangler.jsonc の vars） ----
  PUBLIC_BASE_URL: string;
  AWS_REGION?: string;
  SES_CONFIGURATION_SET?: string;
  SES_EVENTS_QUEUE_URL?: string;
  /** "console" にすると送らずにログへ出す（動作確認用） */
  MAIL_PROVIDER?: string;
  /** SES の送信レート（通/秒） */
  MAX_SEND_RATE?: string;
  /** 毎分の送信に使ってよい秒数（次の起動と重ならないように 60 秒より短く） */
  SEND_BUDGET_SECONDS?: string;
  BACKUP_KEEP_DAYS?: string;
  /**
   * Workers のプラン。"paid"（Workers Paid）にすると、送信・スコア・バックアップをまとめて処理し、パスワードでもログインできる。
   * 空か "free" なら無料プラン向け（少しずつ処理し、ログインはパスキーだけ）。下の 3 つは、プランの既定値を変えたいときだけ入れる
   */
  WORKERS_PLAN?: string;
  /**
   * 毎分の処理 1 回で送る最大の通数（既定：無料 25・有料 制限なし）。無料プランは外部へのリクエストが 1 回 50 までなので、それより小さくする
   */
  MAX_SENDS_PER_RUN?: string;
  /** 毎分の処理 1 回で取り込む SES のイベントの最大数（既定：無料 9・有料 制限なし。1 件ごとに SQS への削除のリクエストが 1 回出る） */
  MAX_SES_EVENTS_PER_RUN?: string;
  /**
   * 読者スコアを毎分この人数ずつ計算する（既定：無料 20・有料は毎晩に全員を一度に計算）。
   * 無料プランは 1 回の CPU 時間が短いので、毎晩は「始める」だけにして、毎分少しずつ進める
   */
  SCORE_BATCH_PER_RUN?: string;
  PRIVACY_URL?: string;
  MAIL_FROM_ADDRESS?: string;
  MAIL_FROM_NAME?: string;
  MAIL_REPLY_TO?: string;
  MAIL_CONTACT?: string;

  // ---- R2 ----
  /** 特典ファイル（キーは content のフォームで指定したもの） */
  FILES?: R2Bucket;
  /** 毎晩のバックアップ */
  BACKUPS?: R2Bucket;

  // ---- Rate Limiting ----
  RL_SIGNUP?: RateLimiter;
  RL_LOGIN?: RateLimiter;
  RL_ALL?: RateLimiter;
}
