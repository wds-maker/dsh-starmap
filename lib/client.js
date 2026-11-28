// dsh-starmap —— 浏览器半侧：在 DSH 里打开意识海
//
// 这一版只做「壳」：右下角 ✦ → 一块玻璃浮窗 → 里面是 /api/dsh-starmap/view?format=html 的 iframe。
// 渲染、HUD、交互全在实时页面里，和导出 HTML 共用同一份实现。
//
// 为什么不再自己在 React 里画一遍：上一版客户端自带一套 Canvas2D 星空，
// 和 viz.js 里那套各改各的，最后两个界面长得不一样、修 bug 修两遍。
// 现在浮窗坏了就是 iframe 坏了，好定位。
//
// 四条退路（历史教训：曾经的全屏层只留一个关闭按钮，卡住就出不来）：
//   1. 右上角 ✕        2. Esc
//   3. 点浮窗外遮罩     4. 再点一次右下角 ✦
window.__ModuleLoader__.load({
  id: 'dsh-starmap',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const PAGE = '/api/dsh-starmap/view?format=html&view=';

    const STYLE_ID = 'dsh-starmap-client-style';
    const CSS = `
      .sm-launch {
        position: fixed; right: 22px; bottom: 22px; z-index: 2147483000;
        width: 42px; height: 42px; border-radius: 50%; cursor: pointer;
        display: grid; place-items: center; padding: 0;
        color: rgba(214, 228, 255, 0.86);
        background: linear-gradient(180deg, rgba(20, 30, 58, 0.86), rgba(10, 16, 34, 0.86));
        border: 1px solid rgba(120, 160, 255, 0.26);
        box-shadow: 0 10px 30px -14px rgba(0, 0, 0, 0.9), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        backdrop-filter: blur(12px);
        transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s ease, color 0.25s ease;
      }
      .sm-launch:hover {
        color: #fff; border-color: rgba(150, 190, 255, 0.55);
        transform: translateY(-2px) scale(1.04);
        box-shadow: 0 14px 38px -14px rgba(70, 130, 255, 0.7), inset 0 1px 0 rgba(255, 255, 255, 0.1);
      }
      .sm-launch .sm-glyph { font-size: 17px; line-height: 1; filter: drop-shadow(0 0 8px rgba(130, 180, 255, 0.85)); }
      .sm-launch[data-open="1"] { color: #fff; border-color: rgba(150, 190, 255, 0.5); }
      .sm-launch[data-open="1"] .sm-glyph { transform: rotate(45deg); transition: transform 0.3s ease; }

      .sm-scrim {
        position: fixed; inset: 0; z-index: 2147483001;
        background: radial-gradient(120% 100% at 50% 40%, rgba(4, 8, 20, 0.62), rgba(2, 4, 12, 0.82));
        opacity: 0; pointer-events: none; transition: opacity 0.32s ease;
        backdrop-filter: blur(2px);
      }
      .sm-scrim[data-open="1"] { opacity: 1; pointer-events: auto; }

      .sm-window {
        position: fixed; right: 24px; bottom: 24px; z-index: 2147483002;
        width: min(1180px, calc(100vw - 48px)); height: min(820px, calc(100vh - 48px));
        border-radius: 18px; overflow: hidden;
        border: 1px solid rgba(120, 160, 255, 0.22);
        box-shadow: 0 40px 120px -40px rgba(0, 0, 0, 0.95), 0 0 0 1px rgba(8, 12, 26, 0.9);
        background: #04060f;
        transform: translateY(14px) scale(0.985); opacity: 0;
        pointer-events: none;
        transition: opacity 0.32s ease, transform 0.34s cubic-bezier(0.16, 1, 0.3, 1);
      }
      .sm-window[data-open="1"] { opacity: 1; transform: none; pointer-events: auto; }
      .sm-window iframe { width: 100%; height: 100%; border: 0; display: block; background: #04060f; }

      .sm-tools { position: absolute; right: 10px; top: 10px; display: flex; gap: 6px; z-index: 3; }
      .sm-tools button {
        appearance: none; border: 1px solid rgba(120, 160, 255, 0.18); background: rgba(8, 14, 30, 0.55);
        color: rgba(200, 216, 250, 0.7); width: 28px; height: 28px; border-radius: 9px;
        cursor: pointer; font-size: 13px; line-height: 1; display: grid; place-items: center;
        backdrop-filter: blur(10px); transition: all 0.2s ease;
      }
      .sm-tools button:hover { color: #fff; border-color: rgba(150, 190, 255, 0.5); background: rgba(30, 46, 86, 0.7); }

      .sm-fallback {
        position: absolute; inset: 0; display: grid; place-items: center; gap: 14px;
        color: rgba(200, 216, 250, 0.8); font-size: 12.5px; text-align: center; line-height: 1.9;
        background: #04060f;
      }
      .sm-fallback a {
        color: #9dc0ff; border: 1px solid rgba(120, 160, 255, 0.3); border-radius: 999px;
        padding: 7px 16px; text-decoration: none; display: inline-block; margin-top: 6px;
      }
    `;

    function ensureStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    function contextQuery(context) {
      let query = '';
      if (context && context.sessionId) query += '&session=' + encodeURIComponent(context.sessionId);
      if (context && context.cwd) query += '&cwd=' + encodeURIComponent(context.cwd);
      return query;
    }

    function StarMapShell(props) {
      const host = props && props.host;
      const [open, setOpen] = React.useState(false);
      const [view, setView] = React.useState('global');
      const [broken, setBroken] = React.useState(false);
      const frameRef = React.useRef(null);

      // 当前会话从 DSH 客户端服务读：uiSession 给主会话 id，sessions 给 cwd。
      // 两者都读不到就返回空；宿主路由会回落到 workspaceRoot，绝不回落到别的会话。
      const readContext = React.useCallback(() => {
        try {
          const sessionId = host?.uiSession?.current?.getSnapshot?.()?.key;
          const byId = sessionId ? host?.sessions?.list?.getSnapshot?.()?.byId : null;
          const cwd = byId && byId[sessionId] ? byId[sessionId].cwd : undefined;
          return { sessionId: typeof sessionId === 'string' ? sessionId : '', cwd: typeof cwd === 'string' ? cwd : '' };
        } catch {
          return { sessionId: '', cwd: '' };
        }
      }, [host]);
      const [context, setContext] = React.useState(() => readContext());

      React.useEffect(() => {
        const disposers = [];
        const refresh = () => setContext(readContext());
        try {
          const off = host?.uiSession?.current?.subscribe?.(refresh);
          if (typeof off === 'function') disposers.push(off);
        } catch {
          /* 服务缺失就不订阅 */
        }
        try {
          const off = host?.sessions?.list?.subscribe?.(refresh);
          if (typeof off === 'function') disposers.push(off);
        } catch {
          /* 服务缺失就不订阅 */
        }
        return () => {
          for (const off of disposers) off();
        };
      }, [host, readContext]);

      // 打开时再读一次：插件挂载时服务可能还没就绪，不能只靠订阅。
      React.useEffect(() => {
        if (open) setContext(readContext());
      }, [open, readContext]);

      // iframe 被宿主策略挡住时，onError 往往不触发，但 contentDocument 会是空的/取不到。
      // 宁可给一个「在新标签打开」的按钮，也不要让人盯着一块黑玻璃。
      const checkFrame = React.useCallback(() => {
        try {
          const doc = frameRef.current && frameRef.current.contentDocument;
          const ok = Boolean(doc && doc.body && doc.body.childElementCount > 0);
          setBroken(!ok);
        } catch {
          setBroken(true);
        }
      }, []);

      React.useEffect(() => {
        ensureStyle();
      }, []);

      const close = React.useCallback(() => setOpen(false), []);

      // 退路 2：Esc（浮窗聚焦时 iframe 自己也会处理，这里兜住浮窗外焦点的情况）
      React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') close();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, close]);

      // 页面里按 Esc / 关面板时，通过 postMessage 请父窗口关掉
      React.useEffect(() => {
        const onMessage = (event) => {
          const data = event && event.data;
          if (data && data.type === 'starmap:close') close();
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
      }, [close]);

      React.useEffect(() => {
        if (!open) setBroken(false);
      }, [open]);

      const src = PAGE + encodeURIComponent(view) + contextQuery(context);
      const popOut = () => window.open(src, '_blank', 'noopener');

      // 自动导入开关：真值在 host 的 autoimport.json 里，这里只是它的镜子。
      const [autoOn, setAutoOn] = React.useState(null);
      React.useEffect(() => {
        if (!open) return undefined;
        let alive = true;
        fetch('/api/dsh-starmap/autoimport?action=status', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && typeof data === 'object') setAutoOn(data.enabled === true);
          })
          .catch(() => {
            /* 宿主没挂接口就算了 */
          });
        return () => {
          alive = false;
        };
      }, [open]);

      const toggleAuto = () => {
        fetch('/api/dsh-starmap/autoimport?action=toggle', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => setAutoOn(data.enabled === true))
          .catch(() => {
            /* 失败就保持原样，不假装成功 */
          });
      };

      return h(
        React.Fragment,
        null,
        h('div', { className: 'sm-scrim', 'data-open': open ? '1' : '0', onClick: close }),
        h(
          'div',
          { className: 'sm-window', 'data-open': open ? '1' : '0', role: 'dialog', 'aria-label': '意识海' },
          h(
            'div',
            { className: 'sm-tools' },
            h(
              'button',
              {
                type: 'button',
                title:
                  autoOn === null
                    ? '自动导入：状态未知'
                    : autoOn
                      ? '自动导入：开（每轮结束导本会话，点一下关）'
                      : '自动导入：关（点一下开启，每轮结束导本会话）',
                onClick: toggleAuto,
                style: autoOn ? { color: '#9fe6b0', borderColor: 'rgba(120, 220, 160, 0.45)' } : undefined,
              },
              autoOn === null ? '◌' : autoOn ? '●' : '○',
            ),
            h(
              'button',
              { type: 'button', title: '在新标签打开', onClick: popOut },
              '⤢',
            ),
            h('button', { type: 'button', title: '关闭 (Esc)', onClick: close }, '✕'),
          ),
          open
            ? h('iframe', {
                ref: frameRef,
                src,
                title: '意识海',
                allow: 'fullscreen',
                onLoad: checkFrame,
                onError: () => setBroken(true),
              })
            : null,
          broken
            ? h(
                'div',
                { className: 'sm-fallback' },
                h('div', null, '浮窗没能加载实时页面（可能是宿主限制了 iframe）。'),
                h('a', { href: src, target: '_blank', rel: 'noopener' }, '在新标签打开意识海'),
              )
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sm-launch',
            'data-open': open ? '1' : '0',
            title: open ? '收起意识海' : '打开意识海',
            'aria-label': '意识海',
            onClick: () => setOpen((v) => !v),
          },
          h('span', { className: 'sm-glyph' }, '✦'),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 动态取服务：uiSession/sessions 由 DSH 客户端提供；缺失时只影响视图上下文，
        // 不能让整个浮窗插件因为注入失败而消失。
        const service = (name) => {
          try {
            if (typeof ctx.get === 'function') return ctx.get(name);
            return ctx[name];
          } catch {
            return null;
          }
        };
        const host = {
          get uiSession() {
            return service('uiSession');
          },
          get sessions() {
            return service('sessions');
          },
        };
        ctx.slots.inject('shell.overlay', function* () {
          yield ctx.slots.register(
            { name: 'shell.overlay', id: 'starmap', order: 1200 },
            (props) => h(StarMapShell, { ...(props || {}), host }),
          );
        });
      },
    };
  },
});
