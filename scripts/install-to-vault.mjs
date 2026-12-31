import * as fs from "fs";
import * as path from "path";

const vaultPath = process.argv[2];
if (!vaultPath) {
  console.error("Usage: node scripts/install-to-vault.mjs <path-to-obsidian-vault>");
  process.exit(1);
}

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const pluginDir = path.join(vaultPath, ".obsidian", "plugins", "agent-post");
fs.mkdirSync(pluginDir, { recursive: true });

for (const file of ["main.js", "manifest.json", "styles.css"]) {
  const src = path.join(root, file);
  if (!fs.existsSync(src)) {
    console.error(`Missing build artifact: ${src}. Run "npm run build" first.`);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(pluginDir, file));
}

console.log(`Installed Agent Post plugin into: ${pluginDir}`);
console.log("Enable \"Agent Post\" in Obsidian -> Settings -> Community Plugins.");
