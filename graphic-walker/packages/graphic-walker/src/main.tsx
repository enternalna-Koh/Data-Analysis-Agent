import React from 'react';
import { createRoot } from 'react-dom/client';
import { LocalApp } from './local/App';
import { openWorkspace } from './local/workspace';
import './main.css';

const root = createRoot(document.getElementById('root') as HTMLElement);
root.render(<div className="local-startup">正在恢复本地工作区…</div>);
openWorkspace().then((workspace) => {
    root.render(<LocalApp workspace={workspace} />);
}).catch((error) => {
    root.render(<div className="local-startup" role="alert">
        <h2>暂时无法恢复本地工作区</h2>
        <p>{error instanceof Error ? error.message : String(error)}</p>
        <p>已保存的数据不会被空白工作区覆盖。请检查浏览器的站点存储设置，或关闭其他旧版标签页后重试。</p>
        <button onClick={() => location.reload()}>重新加载</button>
    </div>);
});
