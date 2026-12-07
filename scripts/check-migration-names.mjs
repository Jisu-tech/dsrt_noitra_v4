import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const migrationDirectory = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
const migrationPattern = /^(\d{14})_([a-z0-9][a-z0-9_-]*)\.sql$/;
const entries = await readdir(migrationDirectory, { withFileTypes: true });
const files = entries.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
  .map((entry) => entry.name)
  .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

const errors = [];
if (files.length === 0) errors.push("No SQL migrations were found.");

let previousTimestamp = "";
for (const file of files) {
  const match = migrationPattern.exec(file);
  if (!match) {
    errors.push(`${file}: expected <14-digit-timestamp>_<lowercase-name>.sql`);
    continue;
  }

  const timestamp = match[1];
  const [year, month, day, hour, minute, second] = [
    Number(timestamp.slice(0, 4)), Number(timestamp.slice(4, 6)), Number(timestamp.slice(6, 8)),
    Number(timestamp.slice(8, 10)), Number(timestamp.slice(10, 12)), Number(timestamp.slice(12, 14)),
  ];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const validTimestamp = date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month
    && date.getUTCDate() === day && date.getUTCHours() === hour
    && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
  if (!validTimestamp) errors.push(`${file}: timestamp is not a valid UTC calendar date and time.`);
  if (timestamp === previousTimestamp) errors.push(`${file}: duplicate migration timestamp ${timestamp}.`);
  if (timestamp < previousTimestamp) errors.push(`${file}: timestamp order is not increasing.`);
  previousTimestamp = timestamp;
}

if (errors.length > 0) {
  for (const error of errors) console.error(`Migration naming error: ${error}`);
  process.exitCode = 1;
} else {
  console.info(`Verified ${files.length} timestamped SQL migrations.`);
}
