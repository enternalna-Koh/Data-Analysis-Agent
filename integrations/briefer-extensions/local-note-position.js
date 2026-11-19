// Plan a narrow note move through Briefer's public updateOrder operation. The
// caller owns the document lock, draft barrier, revision check and transaction.
export function planNotePosition(groups, {blockId, afterBlockId}, check) {
  check(blockId !== afterBlockId, 'INVALID_BLOCK_POSITION', '不能把说明单元格移动到它自己之后。');
  const locate = id => groups.flatMap((group, index) => group.blockIds.includes(id) ? [{...group, index}] : []);
  const source = locate(blockId), anchor = locate(afterBlockId);
  check(source.length && anchor.length, 'BLOCK_NOT_FOUND', '当前笔记本找不到需要移动的说明或目标单元格。', {}, 404);
  check(source.length === 1 && anchor.length === 1, 'BLOCK_POSITION_AMBIGUOUS', '单元格布局有重复引用，不能安全调整顺序。', {}, 409);
  check(source[0].blockIds.length === 1 && anchor[0].blockIds.length === 1, 'BLOCK_GROUPED', '说明或目标位于多标签组中，请先在页面明确其布局。', {}, 409);
  return {
    groupId: source[0].groupId,
    // Native updateOrder inserts before deleting the original group.
    targetIndex: anchor[0].index + 1,
    changed: source[0].index !== anchor[0].index + 1,
  };
}
