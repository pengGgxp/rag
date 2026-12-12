/**
 * 旧预览地址 `/resource-willow` 的收口。
 *
 * Willow 页面已经成为正式的「我的资源」，不再需要一条对照用的独立路由：
 * 这里保留路径并 307 到 `/resources`，让已经发出去或收藏的地址继续可用。
 *
 * 为什么用路由处理器而不是页面里的 `redirect()`：
 * 页面级 `redirect()` 会被根布局的 Suspense 边界包住，实际返回的是一条 200 加
 * 客户端跳转（RSC 里带 `NEXT_REDIRECT` digest），浏览器要先跑完 JS 才换地址，
 * 中间会闪一次加载壳。路由处理器在收到请求时直接返回 307，浏览器一跳到底。
 *
 * 为什么跳转目标写相对路径 `/resources` 而不是 `new URL(..., request.url)`：
 * standalone 服务拿到的 `request.url` 主机来自监听地址（`localhost`），拼成绝对
 * 地址会把从 `127.0.0.1` 进来的访客送到 `localhost`。后端的跨域白名单按来源
 * 精确匹配，换了主机名就会被判成另一个站点、所有接口 403。相对路径由浏览器按
 * 当前来源解析，主机名与端口原样保留。
 *
 * 查询串必须原样带过去：`?path=`/`?q=`/`?file=` 是资源库自己的深链接参数，
 * 由 `WillowExplorer` 消费；丢掉它们会让旧链接落回根目录。
 *
 * Args:
 *   request: 原始请求，用于取地址里的查询串。
 *
 * Returns:
 *   指向 `/resources` 的 307；没有查询串时不带 `?`。
 */
export function GET(request: Request) {
  const search = new URL(request.url).search;
  return new Response(null, {
    status: 307,
    headers: { Location: `/resources${search}` },
  });
}
