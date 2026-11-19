/** A template containing only comments is not a newly authored code cell. */
export function hasExecutableSource(source, language) {
  let remaining=String(source??'').trimStart();
  const sql=String(language??'').toLowerCase()==='sql';
  while(remaining){
    if(remaining.startsWith(sql?'--':'#')){
      const end=remaining.indexOf('\n');
      if(end<0)return false;
      remaining=remaining.slice(end+1).trimStart();continue;
    }
    if(sql&&remaining.startsWith('/*')){
      const end=remaining.indexOf('*/',2);
      if(end<0)return false;
      remaining=remaining.slice(end+2).trimStart();continue;
    }
    return true;
  }
  return false;
}
