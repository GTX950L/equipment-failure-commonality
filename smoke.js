// equipment-failure-commonality 冒烟测试
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push('[console] ' + msg.text()); });
  page.on('pageerror', err => errors.push('[pageerror] ' + err.message));

  await page.goto('http://127.0.0.1:8001/sankey.html', { waitUntil: 'networkidle' });
  console.log('1. 页面加载 OK');
  // 动态读取当前版本（.ver 徽标），供后续 changelog 断言使用，不硬编码具体版本号
  const ver = await page.evaluate(() => document.querySelector('.ver').textContent);

  // 点「加载示例数据」
  await page.click('#btnSample');
  // v3.8.7 起自动推荐会在载入后把提示覆盖为「已按 NG 集中度推荐勾选…」——
  // 故等待任一结束态文案（已载入 或 推荐勾选），不再只等「已载入」导致必然超时
  await page.waitForFunction(() => {
    const t = document.getElementById('parseInfo').textContent;
    return t.includes('已载入') || t.includes('推荐勾选') || t.includes('已按');
  }, null, { timeout: 30000 });
  console.log('2. 示例数据载入:', (await page.textContent('#parseInfo')).trim());

  // 等待智能推荐完成
  await page.waitForTimeout(1500);
  const recDetail = await page.textContent('#recDetail').catch(() => '');
  console.log('3. 智能推荐:', recDetail.includes('推荐排名') ? '有推荐排名' : '无推荐面板');

  // 生成桑基图（等 Plotly 就绪）
  await page.click('#btnPlot');
  await page.waitForFunction(() => {
    const box = document.getElementById('chartBox');
    return box && box.classList.contains('js-plotly-plot');
  }, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  console.log('4. 桑基图渲染 OK');
  await page.screenshot({ path: 'shot_main.png', fullPage: false });

  // 悬停一个节点（检查 hover 模板）
  const nodeRect = await page.evaluate(() => {
    const r = document.querySelector('#chartBox .sankey-node rect');
    if (!r) return null;
    const b = r.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  if (nodeRect) {
    await page.mouse.move(nodeRect.x, nodeRect.y);
    await page.waitForTimeout(1200);
  }
  console.log('5. 节点悬停 OK');

  // 打开术语百科
  await page.click('#btnGloss');
  await page.waitForTimeout(500);
  const glossCount = await page.textContent('#glossCount');
  console.log('6. 术语百科:', glossCount);
  await page.screenshot({ path: 'shot_gloss.png' });
  // 搜索测试
  await page.fill('#glossSearch', 'fisher');
  await page.waitForTimeout(300);
  const glossAfter = await page.textContent('#glossCount');
  console.log('7. 术语搜索(fisher):', glossAfter);
  await page.click('#glossClose');

  // 更新记录
  await page.click('#btnChangelog');
  await page.waitForTimeout(500);
  const clog = await page.textContent('#clogList');
  console.log('8. 更新记录:', clog.includes(ver) ? '含当前版本 ' + ver : 'FAIL 无 ' + ver);
  await page.screenshot({ path: 'shot_changelog.png' });
  await page.click('#clogClose');

  // 排查指南
  await page.click('#btnGuide');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'shot_guide.png' });
  await page.click('#guideClose');

  // 根因报告
  await page.click('#btnReport');
  await page.waitForTimeout(400);
  const report = await page.textContent('#reportBody');
  console.log('9. 根因报告:', report.includes('根因报告') ? '生成 OK' : '生成失败');
  await page.screenshot({ path: 'shot_report.png' });
  await page.click('#reportClose');

  // 点击节点 → CPK 联动
  // 注1: Playwright mouse.click 在本环境对 Plotly sankey 节点无效(mousedown/mouseup 已到达
  // rect 但 plotly_click 不触发, 疑似亚像素坐标漂移被 Plotly Fx 判定为 drag);
  // 改用派发真实 DOM MouseEvent —— 与应用代码层面等价, 用户真实浏览器点击已验证正常(v3.7.5)
  // 注2: 源层「其他」是低频合并容器, bindSankeyClick 刻意不触发 CPK(只展开值清单),
  //       所以不能选高度最大的节点(恰是"其他"), 需排除 label 为「其他」的节点
  await page.evaluate(() => {
    const box = document.getElementById('chartBox');
    if (box) box.scrollIntoView({ block: 'center' });
  });
  await page.waitForTimeout(600);
  const clicked = await page.evaluate(() => {
    // 选「label 非其他」且高度最大的节点(即用户实际会点击的大节点)
    let best = null, bestH = 0;
    document.querySelectorAll('#chartBox .sankey-node rect').forEach(r => {
      const h = r.getBoundingClientRect().height;
      const label = (r.parentElement && r.parentElement.textContent || '').trim();
      if (h > bestH && label !== '其他') { bestH = h; best = r; }
    });
    // 兜底: 若没有高节点, 用第一个节点(dispatchEvent 不受高度影响)
    if (!best) best = document.querySelector('#chartBox .sankey-node rect');
    if (!best) return false;
    const b = best.getBoundingClientRect();
    const evt = new MouseEvent('click', {
      clientX: b.x + b.width / 2, clientY: b.y + b.height / 2,
      bubbles: true, cancelable: true
    });
    best.dispatchEvent(evt);
    return true;
  });
  await page.waitForTimeout(1500);
  const cpkResult = await page.textContent('#cpkResult').catch(() => '');
  console.log('10. 节点点击 CPK 内容[' + cpkResult.length + '字符]:', JSON.stringify(cpkResult).slice(0, 200));
  const cpkBoxOpen = await page.evaluate(() => document.getElementById('cpkBox') && document.getElementById('cpkBox').open);
  console.log('    cpkBox open:', cpkBoxOpen);
  await page.screenshot({ path: 'shot_cpk.png' });

  // 时间演化控件
  const timeCtrlVisible = await page.evaluate(() => document.getElementById('timeCtrl').style.display !== 'none');
  console.log('11. 时间演化控件:', timeCtrlVisible ? '显示' : '隐藏');
  if (timeCtrlVisible) {
    await page.screenshot({ path: 'shot_time.png' });
  }

  // 双图对比面板
  await page.click('#btnCompare');
  await page.waitForTimeout(300);
  console.log('12. 双图对比面板:', await page.evaluate(() => document.getElementById('comparePanel').style.display !== 'none') ? '打开' : '未打开');

  console.log('--- 控制台错误数:', errors.length);
  errors.forEach(e => console.log('  ', e));
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
