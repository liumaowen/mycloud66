// 垫片：平台 start-express.sh 优先选中 index.js，这里动态加载瞬乐单文件服务 server.mjs
(async () => {
  await import('./server.mjs');
})().catch((err) => {
  console.error('[shim] failed to start server.mjs', err);
  process.exit(1);
});
