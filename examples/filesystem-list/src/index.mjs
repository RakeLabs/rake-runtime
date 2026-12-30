import { fileURLToPath } from "node:url";
import { filesystemConnector, listFiles, readFile } from "rake-connector-filesystem";
import { Rake } from "rake-runtime";

const root = fileURLToPath(new URL("../data", import.meta.url));

const rake = await Rake.create({
  connectors: [filesystemConnector],
  sources: {
    data: { connector: "filesystem", config: { root } },
  },
});

try {
  const source = rake.source("data");
  console.log(`source: ${source.name} (${source.manifest.id} v${source.manifest.version})`);
  console.log(`capabilities: ${source.capabilities().join(", ")}`);
  console.log("");

  const listing = await listFiles(source, { recursive: true });
  for (const entry of listing.entries) {
    console.log(`${entry.type.padEnd(9)} ${String(entry.size).padStart(6)}  ${entry.path}`);
  }

  console.log("");
  console.log("--- people.csv ---");
  const chunks = [];
  for await (const chunk of readFile(source, { path: "people.csv" })) {
    chunks.push(Buffer.from(chunk));
  }
  process.stdout.write(Buffer.concat(chunks).toString("utf8"));
} finally {
  await rake.close();
}
