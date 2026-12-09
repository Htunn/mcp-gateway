// Generates schemas/gateway.schema.json from the manifest validator so editors can validate gateway.yaml.
import { mkdirSync, writeFileSync } from "node:fs";
import { manifestJsonSchema } from "../dist/index.js";

mkdirSync(new URL("../schemas/", import.meta.url), { recursive: true });
const schema = { $id: "https://github.com/Htunn/mcp-gateway/schemas/gateway.schema.json", title: "mcp-gateway manifest", ...manifestJsonSchema() };
writeFileSync(new URL("../schemas/gateway.schema.json", import.meta.url), `${JSON.stringify(schema, null, 2)}\n`);
