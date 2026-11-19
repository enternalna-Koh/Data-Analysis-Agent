import React from 'react';
import Legacy from 'briefer-original:pivotTable';
import {LegacyGwBoundary} from './gw-block';
export default function LegacyPivot(props:any){return <LegacyGwBoundary Legacy={Legacy} legacyKind="pivot" {...props}/>}
