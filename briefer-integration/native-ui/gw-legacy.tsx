import React from 'react';
import Legacy from 'briefer-original:visualization';
import {LegacyGwBoundary} from './gw-block';
export default function LegacyVisualization(props:any){return <LegacyGwBoundary Legacy={Legacy} legacyKind="chart" {...props}/>}
