import policy from './sql-policy.json' with {type:'json'};

// The connector reads this same policy file. Keep Agent guidance and validation
// in agreement without claiming that every combination of listed SQL is valid.
export function sqlCapabilities() {
  return {
    policyVersion:policy.version, appliesTo:'platform connections only',
    singleStatement:true, readOnly:true, maxSqlLength:policy.maxSqlLength,
    supports:['SELECT','non-recursive WITH','JOIN','UNION','aggregate FILTER','window functions','IS DISTINCT FROM','IS NOT DISTINCT FROM'],
    functions:policy.functions,
    postgres:{dialect:'postgres',additionalFunctions:policy.postgresFunctions,functionAliases:policy.postgresAliases,tableFunctions:policy.postgresTableFunctions,lateral:'only listed JSON table functions',additionalCastTypes:policy.postgresTypes,functionScope:'unqualified built-ins; search_path=pg_catalog'},
    snowflake:{dialect:'snowflake',additionalFunctions:policy.snowflakeFunctions},
    restrictions:['No data writes, multiple statements, recursive CTEs or arbitrary user-defined functions.','Tables remain restricted to the selected connection and authorized catalog.','Unlisted syntax/functions may be rejected; inspect the specific SQL_* error.'],
    repair:'Read the failed block and error, modify that block, then follow its returned runId. At most two evidence-based repairs; use Python on verified SQL results for unsupported reshaping.'
  };
}
