// Runs the built server for bench/run.mjs, and exits when its stdin closes, so the CPU profile
// is written (a killed process writes none, and Windows has no SIGINT to send it).
import { startServer } from '../dist/server.js';

startServer({ port: Number(process.argv[2]), log: false });
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
