// One-time setup: create .env from .env.example and generate ADAPTER_SECRET if it is empty.
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

if (!existsSync(".env")) { copyFileSync(".env.example", ".env"); console.log("created .env from .env.example"); }
let env = readFileSync(".env", "utf8");
if (!env.endsWith("\n")) env += "\n";
if (/^ADAPTER_SECRET=\S+/m.test(env)) console.log("ADAPTER_SECRET already set (show it with: npm run secret)");
else {
  const secret = randomBytes(24).toString("hex");
  env = /^ADAPTER_SECRET=.*$/m.test(env) ? env.replace(/^ADAPTER_SECRET=.*$/m, `ADAPTER_SECRET=${secret}`) : env + `ADAPTER_SECRET=${secret}\n`;
  console.log("generated ADAPTER_SECRET (show it with: npm run secret)");
}
writeFileSync(".env", env);
if (!/^ELEVENLABS_API_KEY=\S+/m.test(env)) console.log("\nNext: put your ElevenLabs API key into .env (ELEVENLABS_API_KEY=...)");
else console.log("\nReady: npm start");
