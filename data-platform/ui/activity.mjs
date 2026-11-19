const empty = () => ({version:1,recent:[],favorites:[]});
const validId = id => typeof id === 'string' && id.length > 0 && id.length < 200;

/** UI preferences only: no rows, filenames or component state are stored here. */
export function createDataActivity(projectId, storage = globalThis.localStorage) {
  const key = `data-browser:activity:v1:${projectId}`;
  let memory = empty(), persistent = true;
  function read() {
    if (!persistent) return memory;
    try {
      const value = JSON.parse(storage.getItem(key) || 'null');
      if (value?.version !== 1) return empty();
      const seen = new Set();
      const recent = (Array.isArray(value.recent) ? value.recent : [])
        .filter(row => row && validId(row.id) && Number.isFinite(row.usedAt) && !seen.has(row.id) && seen.add(row.id))
        .sort((a,b) => b.usedAt-a.usedAt).slice(0,12);
      return {version:1,recent,favorites:[...new Set((Array.isArray(value.favorites)?value.favorites:[]).filter(validId))]};
    } catch { return memory; }
  }
  function save(value) {
    memory = value;
    try { storage.setItem(key,JSON.stringify(value)); }
    catch { persistent = false; }
    return value;
  }
  return {
    key, read, get persistent() { return persistent; },
    record(dataset, action = 'preview', now = Date.now()) {
      if (!validId(dataset?.id)) return read();
      const current = read();
      return save({...current,recent:[{id:dataset.id,version:dataset.currentVersion??dataset.version,action,usedAt:now},...current.recent.filter(row=>row.id!==dataset.id)].slice(0,12)});
    },
    toggleFavorite(id) {
      if (!validId(id)) return read();
      const current = read();
      return save({...current,favorites:current.favorites.includes(id)?current.favorites.filter(value=>value!==id):[...current.favorites,id]});
    },
  };
}

export function visibleActivity(activity, datasets) {
  const byId = new Map(datasets.map(dataset=>[dataset.id,dataset]));
  return {
    recent:activity.recent.filter(row=>byId.has(row.id)).map(row=>({...row,dataset:byId.get(row.id)})),
    favorites:activity.favorites.filter(id=>byId.has(id)).map(id=>byId.get(id)),
  };
}
