// Keep metric insertion in Briefer's native row flow without persisting a new block type.
function replace(source,from,to,count=1){
  if(source.split(from).length-1!==count)throw new Error('Metric insertion boundary changed: '+from)
  return source.split(from).join(to)
}

export function adaptMetricInsertionEditor(source,modulePath){
  source=source.replaceAll('\r\n','\n')
  source=replace(source,'  onAddBlock,\n  writebackEnabled,','  onAddBlock,\n  onAddMetric,\n  writebackEnabled,')
  source=replace(source,'  onAddBlock: (type: BlockType, index: number) => void','  onAddMetric: (index: number) => void\n  onAddBlock: (type: BlockType, index: number) => void',2)
  source=replace(source,'        onAddBlock={addBlockHandler}','        onAddMetric={() => onAddMetric(index)}\n        onAddBlock={addBlockHandler}')
  source=replace(source,'          onAddBlock={props.onAddBlock}','          onAddMetric={props.onAddMetric}\n          onAddBlock={props.onAddBlock}',2)
  source=replace(source,'  const onAddBlock = useCallback(',`  const onAddMetric = useCallback((index: number) => {
    const blockId = requestMetricInsertion(props.document.id, props.yDoc, index)
    editorAPI.insert(blockId, { scrollIntoView: true })
  }, [props.document.id, props.yDoc, editorAPI])

  const onAddBlock = useCallback(`)
  source=replace(source,'          onAddBlock={onAddBlock}','          onAddMetric={onAddMetric}\n          onAddBlock={onAddBlock}')
  source=replace(source,'    onAddBlock,\n    props.isEditable,','    onAddBlock,\n    onAddMetric,\n    props.isEditable,')
  source=replace(source,'                        onAddBlock={addBlockToBottom}','                        onAddMetric={() => onAddMetric(layout.value.length)}\n                        onAddBlock={addBlockToBottom}')
  return `import {requestMetricInsertion} from '${modulePath}';\n`+source
}

export function adaptMetricInsertionMenu(source){
  source=source.replaceAll('\r\n','\n')
  source=replace(source,'  onAddBlock: (type: BlockType) => void','  onAddMetric: () => void\n  onAddBlock: (type: BlockType) => void',2)
  source=replace(source,'{props.isEditable && (showOptions || props.alwaysOpen) && (','{props.isEditable && (showOptions || props.alwaysOpen || props.isLast) && (')
  source=replace(source,'          onAddBlock={addBlockHandler}','          onAddMetric={() => { props.onAddMetric(); setShowOptions(false) }}\n          inline={props.isLast || props.alwaysOpen}\n          onAddBlock={addBlockHandler}')
  source=replace(source,'interface BlockListProps {','interface BlockListProps {\n  inline: boolean')
  source=replace(source,'    <div className="w-full absolute z-30 -translate-y-2">','    <div className={clsx("notebook-block-insertion", !props.inline && "absolute z-30 w-full -translate-y-2")}>')
  source=replace(source,'        <TriangleUp />','        {!props.inline && <TriangleUp />}')
  source=replace(source,'className="w-full bg-white py-1 rounded-md border border-gray-200 flex items-center justify-center divide-x divide-gray-200 shadow-lg"','className="notebook-block-menu" role="toolbar" aria-label="添加单元格"')
  source=replace(source,'        {props.writebackEnabled && (',`        <BlockSuggestion
          id="add-block-metric"
          icon={<span className="notebook-metric-icon" aria-hidden="true">123</span>}
          onAdd={props.onAddMetric}
          text="指标卡"
        />
        {props.writebackEnabled && (`)
  source=replace(source,'        onClick={onClick}','        aria-label={props.id === "add-block-metric" ? "添加指标卡" : undefined}\n        onClick={onClick}')
  return source
}
