import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export async function loadGuard() {
  const inline = async (path) => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(await readFile(new URL(path, import.meta.url), "utf8"))).toString("base64")}`;
  const source = (await readFile(new URL("../src/index.ts", import.meta.url), "utf8"))
    .replace('import { EmailMessage } from "cloudflare:email";', 'class EmailMessage { constructor(from, to, raw) { this.raw = raw; } }')
    .replace('"../shared/resume"', JSON.stringify(await inline("../shared/resume.ts")))
    .replace('"../shared/protocol"', JSON.stringify(await inline("../shared/protocol.ts")))
    .replace('"../shared/version"', JSON.stringify(await inline("../shared/version.ts")));
  return import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`);
}
