// Native DSH binding only. Business/tool definitions are maintained outside the host.
import { defineTool } from '@deepseek-ai/dsh-tools';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { createAnalysisTools as create } from '../../../../../graphic-analysis/dsh-adapter/tools.mjs';
export const createAnalysisTools = (gateway, workspace) => create(gateway, workspace, { defineTool, HarnessError });
