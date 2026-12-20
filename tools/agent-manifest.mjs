// Writes /agent.json: the version and hash of /agent.tgz, which booth agents check before they update.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { AGENT_VERSION } from "../apps/agent/dist/version.js";

const pub = new URL("../apps/web/public/", import.meta.url);
const sha256 = createHash("sha256").update(readFileSync(new URL("agent.tgz", pub))).digest("hex");
writeFileSync(new URL("agent.json", pub), JSON.stringify({ version: AGENT_VERSION, sha256 }));
console.log(`agent ${AGENT_VERSION} ${sha256}`);
