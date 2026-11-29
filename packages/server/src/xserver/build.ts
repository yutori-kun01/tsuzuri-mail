import { createHash } from "node:crypto";
import { escapeHtml } from "@tsuzuri/core";
import { page } from "../http/pages.js";

/**
 * Xserver（レンタルサーバー）に置くファイルを作る（手元の CLI：pnpm tsuzuri xserver:build）。
 *
 * 段階 1：.htaccess だけ。すべてのパスを、同じパスのまま Workers へ転送する。
 *         POST（フォームの送信・古いメールのワンクリック配信停止）は 307、それ以外は 302（301 は使わない：ブラウザが覚えてしまい、段階 2 に戻せない）。
 * 段階 2：確認・配信停止・配信設定の静的なページ ＋ .htaccess。
 *         ページは URL の # の後ろからトークンを読み、Workers の API（/api/...）を呼ぶ。外部のスクリプト・フォントは読み込まない。
 *         計測（/c /o /d）・Web 版（/w）・フォーム（/f）・ファイル（/files）・特商法の表記は、引き続き Workers へ転送する。
 *
 * どちらも、Workers の URL（apiBase）を入れて作る。Workers 側では CORS_ORIGINS にこのサイトのオリジンを入れる（段階 2）。
 */
export interface XserverBuildOptions {
  /** Workers の URL（https://… 末尾スラッシュなし） */
  apiBase: string;
}

export type XserverFiles = Record<string, string>;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");

function checkBase(apiBase: string): string {
  const u = new URL(apiBase);
  if (u.protocol !== "https:" && u.hostname !== "localhost") throw new Error("Workers の URL は https:// で始めてください");
  if (u.pathname !== "/" || u.search || u.hash) throw new Error("Workers の URL はホストまで（パスを付けない）にしてください");
  return u.origin;
}

/** 段階 1 の .htaccess */
export function stage1Htaccess(o: XserverBuildOptions): string {
  const base = checkBase(o.apiBase);
  return `# tsuzuri-mail 段階 1：すべて Workers へ転送する（pnpm tsuzuri xserver:build --stage 1 で作成）
# POST はメソッドを保つ 307、それ以外は 302。query はそのまま引き継がれる。
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^(.*)$ https://%{HTTP_HOST}/$1 [R=302,L]
RewriteCond %{REQUEST_METHOD} =POST
RewriteRule ^(.*)$ ${base}/$1 [R=307,L]
RewriteRule ^(.*)$ ${base}/$1 [R=302,L]
`;
}

/** 段階 2 の .htaccess */
export function stage2Htaccess(o: XserverBuildOptions): string {
  const base = checkBase(o.apiBase);
  return `# tsuzuri-mail 段階 2：読者に見せるページはここ、それ以外は Workers へ（pnpm tsuzuri xserver:build --stage 2 で作成）
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^(.*)$ https://%{HTTP_HOST}/$1 [R=302,L]

# 古いメールのワンクリック配信停止（POST）とフォームの送信は、メソッドを保って Workers へ
RewriteCond %{REQUEST_METHOD} =POST
RewriteRule ^((u|f|r)/.*)$ ${base}/$1 [R=307,L]

# 古いメールのリンク（トークンがパスに入っている）は、トークンを # の後ろに移してこのサイトのページへ
RewriteRule ^(confirm|u|p)/([^/]+)$ /$1/#$2 [R=302,NE,L]

# 計測・特典・Web 版・フォーム・ファイル・特商法の表記・送信者情報は Workers へ
RewriteRule ^((c|o|d|w|f|files)/.*)$ ${base}/$1 [R=302,L]
RewriteRule ^(legal(/commerce)?|sent)/?$ ${base}/$1 [R=302,L]

<IfModule mod_headers.c>
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "no-referrer"
  Header always set X-Frame-Options "DENY"
</IfModule>
`;
}

/** 読者のページ（インラインのスクリプトはハッシュで許可する CSP を付ける） */
function readerPage(title: string, body: string, script: string, apiOrigin: string): string {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${sha256(script)}'`,
    `connect-src ${apiOrigin}`,
    "img-src data:",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  const head = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}"><meta name="referrer" content="no-referrer">`;
  return page(title, `${body}<script>${script}</script>`, head);
}

/** 共通のスクリプト：# の後ろのトークンを読み、アドレス欄からは消す */
const COMMON = (api: string) =>
  `var API=${JSON.stringify(api)};var T=decodeURIComponent((location.hash||"").slice(1));if(T)history.replaceState(null,"",location.pathname);` +
  `function $(i){return document.getElementById(i)}function show(t,m){$("title").textContent=t;$("msg").textContent=m;}` +
  `function call(p,b){return fetch(API+p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),credentials:"omit",referrerPolicy:"no-referrer"}).then(function(r){return r.json().catch(function(){return{ok:false}})})}` +
  `var BAD=["リンクが無効です","メール内のリンクからもう一度お試しください。"];var NET=["通信できませんでした","時間をおいてもう一度お試しください。"];`;

const shell = (extra = "") => `<h1 id="title">読み込み中…</h1><p id="msg"></p>${extra}`;

export function buildReaderPages(o: XserverBuildOptions): XserverFiles {
  const api = checkBase(o.apiBase);
  const confirmJs =
    COMMON(api) +
    `if(!T){show(BAD[0],"お手数ですが、もう一度フォームからご登録ください。")}else{call("/api/confirm",{token:T}).then(function(j){` +
    `if(!j.ok)return show(BAD[0],"お手数ですが、もう一度フォームからご登録ください。");if(j.redirect)return location.replace(j.redirect);` +
    `show("登録が完了しました",j.message||"まもなく最初のメールが届きます。")}).catch(function(){show(NET[0],NET[1])})}`;

  const unsubJs =
    COMMON(api) +
    `var b=$("go");if(!T){show(BAD[0],BAD[1]);b.hidden=true}else{show("配信を停止しますか？","停止すると、今後このメールマガジンは届かなくなります。");` +
    `b.addEventListener("click",function(){b.disabled=true;call("/api/unsubscribe",{token:T}).then(function(j){b.hidden=true;` +
    `if(!j.ok)return show(BAD[0],BAD[1]);show("配信を停止しました","これまでお読みいただき、ありがとうございました。")}).catch(function(){b.disabled=false;show(NET[0],NET[1])})})}`;

  const prefsJs =
    COMMON(api) +
    `var f=$("prefs"),list=$("topics"),sel=$("pause"),save=$("save");function el(t,a,x){var e=document.createElement(t);for(var k in a)e.setAttribute(k,a[k]);if(x)e.textContent=x;return e}` +
    `function load(){call("/api/preferences/get",{token:T}).then(function(j){if(!j.ok)return show(BAD[0],BAD[1]);` +
    `if(j.status==="unsubscribed")return show("配信は停止されています","もう一度受け取りたい場合は、登録フォームからご登録ください。");` +
    `show("配信設定","");list.textContent="";if(j.topics.length)list.appendChild(el("h2",{},"受け取るメール"));` +
    `j.topics.forEach(function(t){var l=el("label",{"class":"choice"});var c=el("input",{type:"checkbox",value:t.id});c.checked=t.subscribed;l.appendChild(c);` +
    `var s=el("span",{});s.appendChild(el("b",{},t.name));if(t.description){s.appendChild(el("br",{}));s.appendChild(el("span",{"class":"muted"},t.description))}l.appendChild(s);list.appendChild(l)});` +
    `sel.textContent="";var until=j.pausedUntil?new Date(j.pausedUntil).toLocaleDateString("ja-JP",{timeZone:"Asia/Tokyo"}):"";` +
    `if(until)sel.appendChild(el("option",{value:"keep",selected:"selected"},"このまま（"+until+" までお休み）"));sel.appendChild(el("option",{value:"0"},until?"お休みを終えて再開する":"お休みしない"));` +
    `j.pauseOptions.forEach(function(d){sel.appendChild(el("option",{value:String(d)},d+" 日間お休みする"))});f.hidden=false}).catch(function(){show(NET[0],NET[1])})}` +
    `if(!T){show(BAD[0],BAD[1])}else{load();save.addEventListener("click",function(){save.disabled=true;` +
    `var ids=[].slice.call(list.querySelectorAll("input:checked")).map(function(c){return c.value});` +
    `call("/api/preferences",{token:T,topics:ids,pause:sel.value}).then(function(j){save.disabled=false;$("saved").hidden=!j.ok;if(!j.ok)show("保存できませんでした","配信が停止されているか、リンクが無効です。")}).catch(function(){save.disabled=false;show(NET[0],NET[1])})})}`;

  return {
    "confirm/index.html": readerPage("登録の確認", shell(), confirmJs, api),
    "u/index.html": readerPage("配信停止", shell(`<button type="button" id="go">配信を停止する</button>`), unsubJs, api),
    "p/index.html": readerPage(
      "配信設定",
      shell(`<div id="prefs" hidden><div id="topics"></div>
<h2>しばらくお休みする</h2><select id="pause"></select>
<p class="muted">お休みの間は、メールマガジンも自動のメールも届きません。期間が終わると自動で再開します。</p>
<button type="button" id="save">保存する</button><p id="saved" class="muted" hidden>保存しました。</p>
<p class="muted">すべてのメールを止める場合は、メールの末尾の「配信停止」からお手続きください。</p></div>`),
      prefsJs,
      api,
    ),
    ".htaccess": stage2Htaccess(o),
  };
}
