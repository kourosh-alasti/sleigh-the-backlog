import { initialize, closeDb } from "./db.ts";
try {
  await initialize();
} finally {
  await closeDb();
}
