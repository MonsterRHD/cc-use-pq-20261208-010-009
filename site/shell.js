export function renderPage(entry,id,desk) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>赛程与交流展</title>
<link rel="stylesheet" href="/festival.css">
</head>
<body data-desk="${desk}" data-build="${id}">
<header>
<div><h1>赛程与交流展</h1><p>本地演示日程</p></div>
<nav><a href="/">观众入口</a><a href="/desk">场务入口</a></nav>
</header>
<main>
<p id="live-status" role="status">正在读取赛程</p>
<div id="filters"></div>
<div id="view-buttons"></div>
<aside id="program-updates" aria-label="最新变更"></aside>
<section id="sessions" aria-label="节目"></section>
<section id="tool" aria-label="计划与场务" hidden></section>
</main>
<script type="module" src="/${entry}"></script>
</body></html>`;
}
