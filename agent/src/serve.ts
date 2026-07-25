/**
 * 本機開發入口。組態全部集中在 src/app.ts，與 Vercel function 共用。
 *
 *   npm run api   →   http://localhost:5178
 */
import { buildApp } from './app.js';
import { createHttpApi } from './http.js';
import { FileRunStore } from './service.js';
import { FileSettingsStore } from './settings.js';

// Vercel backends 會注入 PORT；本機沒有就用 5178
const PORT = Number(process.env.PORT ?? 5178);

/**
 * 本機用檔案持久化（重啟後 run_id 仍查得到，回饋不會 404）。
 * Vercel 上檔案系統唯讀，交給 buildApp 決定 —— 有 KV 用 KV，沒有就記憶體並警告。
 */
const { service, config } = buildApp(
  process.env.VERCEL
    ? {}
    : {
        runStore: new FileRunStore(new URL('../.runs.json', import.meta.url).pathname),
        settingsStore: new FileSettingsStore(new URL('../.settings.json', import.meta.url).pathname),
      },
);

createHttpApi(service, { consoleToken: config.consoleToken }).listen(PORT, () => {
  console.log(`\n\u25b8 MenuSifu Decision Brain API  http://localhost:${PORT}`);
  console.log(`  HTTP   GET  /v1/catalog \u00b7 POST /v1/invoke \u00b7 POST /v1/feedback`);
  console.log(`  MCP    POST /mcp`);
  console.log(`  Snap   GET  /v1/stores/${config.storeId}/snapshot`);
  console.log(`  Spec   GET  /v1/openapi.json`);
  console.log(`  UI     GET  /            (operator console)\n`);
  console.log(`  POS    ${config.posLabel}`);
  console.log(`  Model  ${config.model} \u00b7 max ${config.maxSteps} steps`);
  console.log(`  Runs   ${config.persistence}`);
  console.log(`  Console ${config.consoleToken ? '免登入（伺服器注入臨時 token）' : '需手動輸入 key（CONSOLE_ENABLED=0）'}\n`);
  for (const w of config.warnings) console.log(`  \u26a0 ${w}`);
  if (config.warnings.length) console.log('');
});
