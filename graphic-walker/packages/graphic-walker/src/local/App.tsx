import React, { useState, useSyncExternalStore } from 'react';
import { GraphicWalker } from '../root';
import { DataSourceSegmentComponent } from '../dataSource';
import type { IDarkMode } from '../interfaces';
import type { LocalWorkspace } from './workspace';
import './local.css';

const geoList = [
    { name: '世界国家', type: 'GeoJSON' as const, url: '/maps/countries.geo.json' },
    { name: '世界城市', type: 'GeoJSON' as const, url: '/maps/cities.geo.json' },
];

function SaveStatus({ workspace }: { workspace: LocalWorkspace }) {
    const status = useSyncExternalStore(workspace.subscribe, workspace.getStatus);
    return <span className={`local-save ${status.state}`} role="status" data-testid="local-save-status">
        {status.message}
        {status.state === 'error' && <button type="button" onClick={workspace.retry}>重试保存</button>}
    </span>;
}

const features = [
    ['数据导入与检查', '创建数据集：导入 CSV / JSON，或选择 9 个示例；“数据”页查看字段类型、分布和原始记录。'],
    ['图表与自动推荐', '拖拽字段后使用右侧“图表推荐”；工具栏“标记类型”可选全部内置图形。选项会随字段和坐标系统变化。'],
    ['透视表与总计', '标记类型选“表格”，维度放行、指标放列；工具栏“显示摘要”开启总计和小计。'],
    ['筛选、聚合与计算', '字段拖入“筛选器”；指标上的 sum 菜单切换聚合；工具栏“新的计算字段”编写 SQL 表达式（实验功能）。'],
    ['分箱、分面与绘板', '字段旁的菜单可设置分箱等变换；多个维度放入行/列形成分面；工具栏画笔打开数据绘板。'],
    ['地图', '工具栏“坐标系统”切换地理坐标；使用符号地图或区域图，可选择内置地图或导入自己的 GeoJSON。在线底图仍需网络。'],
    ['数据解释与明细', '点击适用图表中的数据标记，在菜单中查看数据解释和对应明细；这部分使用本地计算。'],
    ['主题与渲染器', '齿轮打开可视化设置；支持内置 Vega-Lite / Observable Plot 渲染器，具体图形支持范围不同。'],
    ['多图分析与导出', '“+ 新建”创建多个图表；支持撤销/重做、数据 CSV、图表代码和适用图形的图片导出。'],
    ['自动保存与备份', '数据、字段、全部图表、筛选条件及当前选择自动保存在此浏览器中；“保存到文件”用于备份和迁移。'],
];

export function LocalApp({ workspace }: { workspace: LocalWorkspace }) {
    const [showFeatures, setShowFeatures] = useState(false);
    const [appearance, setAppearance] = useState<IDarkMode>('media');
    return <>
        <header className="local-header">
            <strong>DSH+Grapc Walker测试 <span>Graphic Walker</span></strong>
            <SaveStatus workspace={workspace} />
            <div className="local-actions">
                <label>外观 <select aria-label="外观" value={appearance} onChange={(e) => setAppearance(e.target.value as IDarkMode)}>
                    <option value="media">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
                </select></label>
                <button type="button" aria-expanded={showFeatures} onClick={() => setShowFeatures(!showFeatures)}>功能指南</button>
            </div>
        </header>
        {showFeatures && <section className="local-features" aria-label="功能指南">
            <div className="local-features-title"><h2>本地分析功能</h2><button type="button" onClick={() => setShowFeatures(false)}>收起指南</button></div>
            <p>已开放当前开源版本的本地分析入口。按你的选择，AI 问数与对话制图不启用。数据库直连需要另接计算服务。</p>
            <dl>{features.map(([title, detail]) => <div key={title}><dt>{title}</dt><dd>{detail}</dd></div>)}</dl>
            <p>请始终使用同一浏览器和地址（例如 http://127.0.0.1:2002）。清理该站点数据会清除本地工作区；重要分析可导出备份。</p>
        </section>}
        <DataSourceSegmentComponent provider={workspace.provider} persistence={workspace.persistence} appearance={appearance} vizThemeConfig="g2">
            {(p) => <GraphicWalker
                storeRef={p.storeRef} computation={p.computation} rawFields={p.meta} onMetaChange={p.onMetaChange}
                i18nLang="zh-CN" appearance={appearance} vizThemeConfig="g2"
                hideChartNav={false} hideSegmentNav={false} hideProfiling={false}
                toolbar={{ exclude: [] }} experimentalFeatures={{ computedField: true }}
                geoList={geoList} style={{ flex: 1, minHeight: 0 }}
            />}
        </DataSourceSegmentComponent>
    </>;
}
