// wrangler.jsonc の rules で、htmx の本体を文字列として取り込む
declare module "htmx.org/dist/htmx.min.js" {
  const source: string;
  export default source;
}

// Lucide のアイコン定義（esbuild が JSON としてバンドルする。型は大きいので読ませない）
declare module "lucide-static/icon-nodes.json" {
  const nodes: Record<string, [string, Record<string, string | number>][]>;
  export default nodes;
}
