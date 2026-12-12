// Keep metric insertion in Briefer's native row flow without persisting a new block type.
function replace(source,from,to,count=1){
  if(source.split(from).length-1!==count)throw new Error('Metric insertion boundary changed: '+from)
  return source.split(from).join(to)
}

export function adaptMetricInsertionEditor(source,modulePath){
  source=source.replaceAll('\r\n','\n')
  source=replace(source,"import PlusButton from './PlusButton'","import PlusButton, { BlockList } from './PlusButton'")
  source=replace(source,'  onAddBlock,\n  writebackEnabled,','  onAddBlock,\n  onAddMetric,\n  writebackEnabled,')
  source=replace(source,'  onAddBlock: (type: BlockType, index: number) => void','  onAddMetric: (index: number) => void\n  onAddBlock: (type: BlockType, index: number) => void',2)
  source=replace(source,'        onAddBlock={addBlockHandler}','        onAddMetric={() => onAddMetric(index)}\n        onAddBlock={addBlockHandler}')
  source=replace(source,'          onAddBlock={props.onAddBlock}','          onAddMetric={props.onAddMetric}\n          onAddBlock={props.onAddBlock}',2)
  source=replace(source,'  const onAddBlock = useCallback(',`  const onAddMetric = useCallback((index: number) => {
    const blockId = requestMetricInsertion(props.document.id, props.yDoc, index)
    editorAPI.insert(blockId, { scrollIntoView: true })
    return blockId
  }, [props.document.id, props.yDoc, editorAPI])

  const onAddBlock = useCallback(`)
  source=replace(source,'          onAddBlock={onAddBlock}','          onAddMetric={onAddMetric}\n          onAddBlock={onAddBlock}')
  source=replace(source,'    onAddBlock,\n    props.isEditable,','    onAddBlock,\n    onAddMetric,\n    props.isEditable,')
  source=replace(source,'                        onAddBlock={addBlockToBottom}','                        onAddMetric={() => onAddMetric(layout.value.length)}\n                        onAddBlock={addBlockToBottom}')
  source=replace(source,'  const lastUpdatedAt = useLastUpdatedAt(props.yDoc)',`  const onTopBarAddBlock = useCallback(
    (type: BlockType) => {
      if (props.isSyncing) return
      const index = resolveTopBarInsertionIndex(
        layout.value,
        blocks.value,
        editorState.cursorBlockId
      )
      const blockId = onAddBlock(type, index)
      if (blockId) {
        requestAnimationFrame(() =>
          editorAPI.insert(blockId, { scrollIntoView: true })
        )
      }
    },
    [
      props.isSyncing,
      layout.value,
      blocks.value,
      editorState.cursorBlockId,
      onAddBlock,
      editorAPI,
    ]
  )

  const onTopBarAddMetric = useCallback(() => {
    if (props.isSyncing) return
    const index = resolveTopBarInsertionIndex(
      layout.value,
      blocks.value,
      editorState.cursorBlockId
    )
    const blockId = onAddMetric(index)
    if (blockId) {
      requestAnimationFrame(() =>
        editorAPI.insert(blockId, { scrollIntoView: true })
      )
    }
  }, [
    props.isSyncing,
    layout.value,
    blocks.value,
    editorState.cursorBlockId,
    onAddMetric,
    editorAPI,
  ])

  const showTopInsertBar =
    props.isEditable && !props.isApp && !props.isPDF && !props.isDeleted
  const showRunAll =
    props.role !== 'viewer' && Boolean(props.userId) && !props.isPDF

  const lastUpdatedAt = useLastUpdatedAt(props.yDoc)`)
  source=replace(source,`      {props.role !== 'viewer' && props.userId && (
        <RunAllV2
          disabled={false}
          yDoc={props.yDoc}
          primary={props.isApp}
          userId={props.userId}
          executionQueue={props.executionQueue}
        />
      )}`,`      {(showTopInsertBar || showRunAll) && (
        <div
          className="notebook-editor-toolbar"
          data-testid="notebook-top-block-toolbar"
        >
          {showTopInsertBar && (
            <div className="notebook-editor-toolbar__insert">
              <BlockList
                workspaceId={props.document.workspaceId}
                onAddBlock={onTopBarAddBlock}
                onAddMetric={onTopBarAddMetric}
                writebackEnabled={hasWriteback || domBlocks.length > 0}
                inline={true}
                topbar={true}
              />
            </div>
          )}
          {showRunAll && (
            <div className="notebook-editor-toolbar__actions">
              <RunAllV2
                disabled={false}
                yDoc={props.yDoc}
                primary={props.isApp}
                userId={props.userId!}
                executionQueue={props.executionQueue}
                inline={true}
              />
            </div>
          )}
        </div>
      )}`)
  source=replace(source,"<div className={!props.isPDF ? 'pt-12' : ''}>","<div className={!props.isPDF ? 'pt-6' : ''}>")
  source=replace(source,'                        isLast\n                        alwaysOpen','                        isLast\n                        alwaysOpen={false}')
  return `import {requestMetricInsertion,resolveTopBarInsertionIndex} from '${modulePath}';\n`+source
}

export function adaptMetricInsertionMenu(source){
  source=source.replaceAll('\r\n','\n')
  source=replace(source,"import { useCallback, useEffect, useRef } from 'react'","import { createContext, useCallback, useContext, useEffect, useRef } from 'react'\nconst TopbarMenuContext = createContext(false)")
  source=replace(source,'  onAddBlock: (type: BlockType) => void','  onAddMetric: () => void\n  onAddBlock: (type: BlockType) => void',2)
  source=replace(source,'          onAddBlock={addBlockHandler}','          onAddMetric={() => { props.onAddMetric(); setShowOptions(false) }}\n          inline={props.alwaysOpen}\n          onAddBlock={addBlockHandler}')
  source=replace(source,'interface BlockListProps {','interface BlockListProps {\n  inline: boolean\n  topbar?: boolean')
  source=replace(source,'function BlockList(props: BlockListProps) {','export function BlockList(props: BlockListProps) {')
  source=replace(source,'    <div className="w-full absolute z-30 -translate-y-2">','    <TopbarMenuContext.Provider value={!!props.topbar}>\n    <div className={clsx(props.topbar ? "notebook-block-insertion--topbar" : "notebook-block-insertion", !props.inline && !props.topbar && "absolute z-30 w-full -translate-y-2")}>')
  source=replace(source,'        <TriangleUp />','        {!props.inline && !props.topbar && <TriangleUp />}')
  source=replace(source,'className="w-full bg-white py-1 rounded-md border border-gray-200 flex items-center justify-center divide-x divide-gray-200 shadow-lg"','className={clsx("notebook-block-menu", props.topbar && "notebook-block-menu--topbar")} role="toolbar" aria-label="添加单元格"')
  source=replace(source,'      </div>\n    </div>\n  )\n}','      </div>\n    </div>\n    </TopbarMenuContext.Provider>\n  )\n}')
  source=replace(source,'        {props.writebackEnabled && (',`        <BlockSuggestion
          id="add-block-metric"
          icon={<span className="notebook-metric-icon" aria-hidden="true">123</span>}
          onAdd={props.onAddMetric}
          text="指标卡"
        />
        {props.writebackEnabled && (`)
  source=replace(source,'function BlockSuggestion(props: BlockSuggestionProps) {','function BlockSuggestion(props: BlockSuggestionProps) {\n  const isTopbar = useContext(TopbarMenuContext)')
  source=replace(source,'<div id={props.id} className="w-full text-sm px-1 relative z-30">','<div id={isTopbar ? props.id : undefined} data-block-action={props.id} className="w-full text-sm px-1 relative z-30">')
  source=replace(source,'        onClick={onClick}','        aria-label={props.id === "add-block-metric" ? "添加指标卡" : undefined}\n        onClick={onClick}')
  source=replace(source,'function MultiBlockSuggestion(props: MultiBlockSuggestionProps) {',`function MultiBlockSuggestion(props: MultiBlockSuggestionProps) {
  const isTopbar = useContext(TopbarMenuContext)
  const [alignRight, setAlignRight] = useState(false)
  const updateAlign = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    if (!isTopbar) return
    const btnRect = e.currentTarget.getBoundingClientRect()
    const barRect = e.currentTarget.closest('.notebook-editor-toolbar')?.getBoundingClientRect()
    setAlignRight(!!barRect && btnRect.left + 160 > barRect.right - 8)
  }, [isTopbar])`)
  source=replace(source,'<Menu.Button className="w-full transition-colors transition-100 flex items-center justify-center gap-x-2 p-2 rounded-md text-gray-400 bg-white hover:bg-gray-100 hover:text-gray-700 relative">','<Menu.Button onClick={updateAlign} className="w-full transition-colors transition-100 flex items-center justify-center gap-x-2 p-2 rounded-md text-gray-400 bg-white hover:bg-gray-100 hover:text-gray-700 relative">')
  source=replace(source,'className="absolute z-40 right-0"','className={clsx("absolute z-40 notebook-block-submenu", isTopbar ? (alignRight ? "right-0" : "left-0") : "right-0")}')
  return source
}