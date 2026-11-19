import {createEventChannel} from '/features/graphic-analysis/events.js';
// Browser module identity shares the connection between DSH navigation and notebook UI.
export const notebookEvents=createEventChannel('/api/briefer/v1/events');
