// Source participation is separate from business coverage and from publication
// approval. Callers must still check the exact database/connection version and
// the candidate's validation/review fingerprints before allowing publication.
export function candidateSourceMembership(candidate,selected){
  const base=candidate?.base,joins=candidate?.joins??[];
  if(!base||!Array.isArray(joins)||joins.length>5||!selected?.schema)return null;
  // Compiled candidates persist canonical logical names. A physical name can
  // collide with another table's logical name after a catalog refresh; it must
  // never be treated as an alternate identity for historical candidates.
  const matches=relation=>relation?.schema===selected.schema&&typeof selected.table==='string'&&selected.table.length>0&&relation.table===selected.table;
  let match=matches(base)?{role:'base',schema:base.schema,table:base.table}:null;
  if(!joins.length)return match;
  if(typeof base.alias!=='string'||!base.alias)return null;
  const aliases=new Set([base.alias]);
  for(const join of joins){
    const relation=join?.relation;
    if(!relation||typeof relation.alias!=='string'||!relation.alias||aliases.has(relation.alias)||
      typeof relation.schema!=='string'||typeof relation.table!=='string'||
      !aliases.has(join.left?.table)||typeof join.left?.column!=='string'||!join.left.column||
      typeof join.rightColumn!=='string'||!join.rightColumn||join.cardinality!=='many_to_one')return null;
    // The compiler validates joins in this same order, so every accepted
    // relation must connect to the fact table through previously known aliases.
    aliases.add(relation.alias);
    if(!match&&matches(relation))match={role:'joined',schema:relation.schema,table:relation.table};
  }
  return match;
}
