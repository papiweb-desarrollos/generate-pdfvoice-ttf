/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Centralized error handler to display a user-friendly error overlay.
 * @param error - The error object or message.
 * @param context - A string describing when the error occurred (e.g., 'initialization', 'runtime').
 */
function handleError(error: unknown, context: string) {
  console.error(`Caught unhandled error during ${context}:`, error);
  const overlay = document.getElementById('error-boundary-overlay');
  if (overlay) {
    overlay.style.display = 'flex';
  }
}

// Global error handler for uncaught synchronous exceptions
window.onerror = (message, source, lineno, colno, error) => {
  handleError({ message, source, lineno, colno, error }, 'runtime');
  // Prevent the default browser error handler from running.
  return true;
};

// Global handler for unhandled promise rejections
window.addEventListener('unhandledrejection', (event) => {
  console.error('Caught unhandled promise rejection:', event.reason);
  handleError(event.reason, 'async operation');
});

import {GoogleGenAI} from '@google/genai';
import loader from '@monaco-editor/loader';
import type * as monacoEditor from 'monaco-editor';
import markdownit from 'markdown-it';
import * as pdfjsLib from 'pdfjs-dist';
import {sanitizeHtml} from 'safevalues';
import {setAnchorHref, setElementInnerHtml, windowOpen} from 'safevalues/dom';
import Sortable, {SortableEvent} from 'sortablejs';

interface MarkdownItInstance {
  render: (markdown: string) => string;
}

// Monaco will be loaded dynamically
// Fix: Correctly type the monaco object and editor instances by importing 'monaco-editor' types. This resolves a recursive type definition and an unknown namespace error.
let monaco: typeof monacoEditor | undefined;
type MonacoEditorInstance = monacoEditor.editor.IStandaloneCodeEditor;
interface AppMetadata {
  name?: string;
  title?: string;
}

const metadataResponse = await fetch('metadata.json');
const appMetadata: AppMetadata = (await metadataResponse.json()) as AppMetadata;

interface CookbookData {
  notebookCode: string;
}

const cookbookResponse = await fetch('cookbook.json');
const cookbookMetadata: CookbookData =
  (await cookbookResponse.json()) as CookbookData;

function blobToRaw(blobUrl: string) {
  const pattern =
    /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([^/]+)\/(.+)$/;
  const match = blobUrl.match(pattern);

  if (!match) {
    throw new Error('Invalid GitHub blob URL');
  }

  const [, repo, branch, filePath] = match;
  return `https://raw.githubusercontent.com/${repo}/${branch}/${filePath}`;
}

const rawLink = blobToRaw(cookbookMetadata.notebookCode);

const notebookTitleElement = document.getElementById('notebook-title');
if (notebookTitleElement) {
  // Sanitize metadata.name before setting as textContent to prevent any potential HTML content
  notebookTitleElement.textContent = String(appMetadata.name || '').replace(
    /<[^>]*>/g,
    '',
  );
}
// Sanitize metadata.title before setting as document title
document.title = String(appMetadata.title || '').replace(/<[^>]*>/g, '');

const md: MarkdownItInstance = (
  markdownit as unknown as (
    options?: Record<string, unknown>,
  ) => MarkdownItInstance
)({
  html: true, // This allows HTML tags from markdown, so sanitizeHtml is important for md.render() output
  linkify: true,
  typographer: true,
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'd') {
    e.preventDefault();
    downloadNotebookAsJavaScript();
  }
});

document.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest('a');
  if (a?.href) {
    e.preventDefault();
    windowOpen(window, a.href, '_blank', 'noopener');
  }
});

type Output =
  | {type: 'log' | 'error'; data: string}
  | {type: 'image'; data: string; mime: string};

interface Cell {
  id: string;
  type: 'js' | 'md';
  mode?: 'edit' | 'render';
  outputs: Output[];
  isOutputVisible?: boolean;
  isExecuted?: boolean;
  lastExecutedContent?: string;
}

const notebook = document.getElementById('notebook') as HTMLDivElement;
let cellCounter = 0;
const cells: Cell[] = [];
const monacoInstances: {[key: string]: MonacoEditorInstance} = {};
let cellClipboard: {cellData: Cell; code: string} | null = null;
let focusedCellId: string | null = null;
let lineNumbersVisible = false;

function renderOutputs(outputDiv: HTMLElement, outputs: Output[]) {
  let outputHtml = '';

  outputs.forEach((output) => {
    switch (output.type) {
      case 'log':
        // md.render(output.data) produces HTML. Sanitize it.
        const sanitizedLogContent = sanitizeHtml(md.render(output.data));
        outputHtml += `<div class="console-log">${sanitizedLogContent.toString()}</div>`;
        break;
      case 'error':
        // Escape the error data to prevent XSS
        const escapedErrorData = String(output.data).replace(
          /[<>&"']/g,
          (match) => {
            const escapeMap: {[key: string]: string} = {
              '<': '&lt;',
              '>': '&gt;',
              '&': '&amp;',
              '"': '&quot;',
              "'": '&#x27;',
            };
            return escapeMap[match] || match;
          },
        );
        outputHtml += `<div class="console-error">ERROR: ${escapedErrorData}</div>`;
        break;
      case 'image':
        const imageSrc =
          output.data.startsWith('data:') ||
          output.data.startsWith('http') ||
          output.data.startsWith('./')
            ? output.data
            : `data:${output.mime};base64,${output.data}`;
        // Escape the src attribute to prevent XSS
        const escapedSrc = imageSrc.replace(/[<>"']/g, (match) => {
          const escapeMap: {[key: string]: string} = {
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#x27;',
          };
          return escapeMap[match] || match;
        });
        outputHtml += `<img src="${escapedSrc}" style="max-width: 100%; display: block; margin: 0.5em 0;" />`;
        break;
      default:
        console.error('Unexpected output type:', output);
        break;
    }
  });

  setElementInnerHtml(outputDiv, sanitizeHtml(outputHtml));
}

function parseNotebookFile(content: string) {
  const lines = content.split('\n');
  const cellsData: Array<{
    type: 'js' | 'md';
    code: string;
    mode?: string;
    outputs?: Output[];
  }> = [];
  let jsCodeLines: string[] = [];
  let mdContent = '';
  let outputContent = '';
  let inCodeBlock = false;
  let inMdBlock = false;
  let inOutputBlock = false;
  let mdMode = 'edit';

  const addJsCell = () => {
    if (jsCodeLines.length > 0) {
      cellsData.push({
        type: 'js',
        code: jsCodeLines.join('\n').trim(),
        outputs: [],
      });
      jsCodeLines = [];
    }
  };

  const addMdCell = () => {
    if (mdContent.trim()) {
      cellsData.push({type: 'md', code: mdContent.trim(), mode: mdMode});
      mdContent = '';
    }
  };

  const addOutput = () => {
    if (outputContent.trim() && cellsData.length > 0) {
      const lastJsCell = [...cellsData].reverse().find((c) => c.type === 'js');
      if (lastJsCell) {
        if (!lastJsCell.outputs) lastJsCell.outputs = [];
        lastJsCell.outputs.push({type: 'log', data: outputContent.trim()});
      }
      outputContent = '';
    }
  };

  lines.forEach((line) => {
    const trimmed = line.trim();

    if (trimmed === '// [CODE STARTS]') {
      addMdCell();
      addOutput();
      inCodeBlock = true;
      inMdBlock = inOutputBlock = false;
      return;
    }

    if (trimmed === '// [CODE ENDS]') {
      addJsCell();
      inCodeBlock = false;
      return;
    }

    if (trimmed.startsWith('/* Markdown')) {
      addJsCell();
      addOutput();
      mdMode = trimmed.includes('(render)') ? 'render' : 'edit';
      inMdBlock = true;
      inCodeBlock = inOutputBlock = false;
      return;
    }

    if (trimmed.startsWith('/* Output')) {
      addJsCell();
      addMdCell();
      inOutputBlock = true;
      inCodeBlock = inMdBlock = false;
      return;
    }

    if (trimmed.endsWith('*/')) {
      const contentLine = line.replace(/\*\/\s*$/, '').trim();
      if (contentLine) {
        if (inMdBlock) mdContent += (mdContent ? '\n' : '') + contentLine;
        else if (inOutputBlock) {
          outputContent += (outputContent ? '\n' : '') + contentLine;
        }
      }
      if (inMdBlock) addMdCell();
      else if (inOutputBlock) addOutput();
      inMdBlock = inOutputBlock = false;
      return;
    }

    if (inCodeBlock) jsCodeLines.push(line);
    else if (inMdBlock) mdContent += (mdContent ? '\n' : '') + line;
    else if (inOutputBlock) outputContent += (outputContent ? '\n' : '') + line;
  });

  addJsCell();
  addMdCell();
  addOutput();

  return cellsData;
}

function updateOutputToggle(
  cellId: string,
  isVisible: boolean,
  hasOutput = true,
) {
  const outputDiv = document.getElementById(`${cellId}_output`);
  const outputToggle = outputDiv?.previousElementSibling as HTMLElement;
  const cell = cells.find((c) => c.id === cellId);

  if (outputDiv && outputToggle && cell) {
    if (cell.type === 'md') {
      outputToggle.style.display = 'none';
      return;
    }

    if (hasOutput) {
      outputDiv.style.display = isVisible ? '' : 'none';
      const icon = outputToggle.querySelector('i');
      if (icon) {
        icon.className = `fa-solid ${isVisible ? 'fa-chevron-down' : 'fa-chevron-up'}`;
      }
      outputToggle.style.display = 'flex';
    } else {
      outputToggle.style.display = 'none';
      outputDiv.style.display = 'none';
    }
  }
}

async function addCell(
  code = '',
  type: 'js' | 'md' = 'js',
  preRender = false,
  outputs: Output[] = [],
  index?: number,
) {
  // Monaco is already imported, no need to await
  const cellId = `cell${cellCounter++}`;
  const cellDiv = document.createElement('div');

  cellDiv.className = 'cell';
  cellDiv.id = `cell-container-${cellId}`;
  cellDiv.dataset.cellId = cellId;

  const dragHandle = document.createElement('div');
  dragHandle.className = 'drag-handle';
  dragHandle.textContent = '☰';

  const executionStatus = document.createElement('div');
  executionStatus.className = 'execution-status';
  const checkIcon = document.createElement('i');
  checkIcon.className = 'fa fa-check';
  checkIcon.setAttribute('aria-hidden', 'true');
  executionStatus.appendChild(checkIcon);

  if (type === 'md') {
    executionStatus.style.display = 'none';
  }

  const hoverMenu = document.createElement('div');
  hoverMenu.className = 'cell-hover-menu';

  const runButtonTitle = type === 'md' ? 'Render Markdown' : 'Run Code';
  const runButtonIconClass = type === 'md' ? 'fa-check-double' : 'fa-play';

  const createHoverButton = (
    title: string,
    iconClass: string,
    clickHandler: (e: MouseEvent) => void,
  ): HTMLButtonElement => {
    const button = document.createElement('button');
    button.title = title;
    button.addEventListener('click', clickHandler);
    const icon = document.createElement('i');
    icon.className = `fa-solid ${iconClass}`;
    button.appendChild(icon);
    return button;
  };

  hoverMenu.appendChild(
    createHoverButton(runButtonTitle, runButtonIconClass, () =>
      runCell(cellId),
    ),
  );
  hoverMenu.appendChild(
    createHoverButton('Move Cell Up', 'fa-arrow-up', () =>
      moveCell(cellId, 'up'),
    ),
  );
  hoverMenu.appendChild(
    createHoverButton('Move Cell Down', 'fa-arrow-down', () =>
      moveCell(cellId, 'down'),
    ),
  );
  hoverMenu.appendChild(
    createHoverButton('Delete Cell', 'fa-trash-alt', () => deleteCell(cellId)),
  );

  const editorContainer = document.createElement('div');
  editorContainer.id = `${cellId}_editor_container`;
  editorContainer.className = 'editor-container';

  const outputToggle = document.createElement('div');
  outputToggle.className = 'output-toggle';
  outputToggle.appendChild(document.createTextNode('Output '));
  const chevronIcon = document.createElement('i');
  chevronIcon.className = 'fa-solid fa-chevron-down';
  outputToggle.appendChild(chevronIcon);
  outputToggle.style.display = 'none';

  const outputDiv = document.createElement('div');
  outputDiv.className = 'output';
  outputDiv.id = `${cellId}_output`;
  if (type === 'md') outputDiv.style.display = 'none';

  cellDiv.appendChild(dragHandle);
  cellDiv.appendChild(executionStatus);
  cellDiv.appendChild(hoverMenu);
  cellDiv.appendChild(editorContainer);
  cellDiv.appendChild(outputToggle);
  cellDiv.appendChild(outputDiv);

  outputToggle.addEventListener('click', () => {
    const cell = cells.find((c) => c.id === cellId);
    if (cell && cell.type === 'js' && cell.outputs.length > 0) {
      cell.isOutputVisible = !cell.isOutputVisible;
      updateOutputToggle(cellId, cell.isOutputVisible, true);
    }
  });

  if (notebook) {
    if (index !== undefined) {
      const cellElements = Array.from(notebook.getElementsByClassName('cell'));
      const anchorElement = cellElements[index] as HTMLElement | undefined;
      notebook.insertBefore(cellDiv, anchorElement || null);
    } else {
      notebook.appendChild(cellDiv);
    }
  }

  const editorInstance = monaco.editor.create(editorContainer, {
    value: code,
    language: type === 'md' ? 'markdown' : 'javascript',
    theme: 'custom-dark',
    automaticLayout: true,
    minimap: {enabled: false},
    fontSize: 14,
    wordWrap: 'on',
    lineNumbers: lineNumbersVisible ? 'on' : 'off',
    roundedSelection: false,
    scrollBeyondLastLine: false,
    contextmenu: true,
    scrollbar: {vertical: 'hidden', handleMouseWheel: false},
  });

  monacoInstances[cellId] = editorInstance;

  editorInstance.onDidFocusEditorText(() => {
    focusedCellId = cellId;
  });

  editorInstance.onDidChangeModelContent(() => {
    const currentContent = editorInstance.getValue();
    if (checkContentChanged(cellId, currentContent)) {
      markCellAsUnexecuted(cellId);
    }
  });

  const newCellData: Cell = {
    id: cellId,
    type,
    mode: type === 'md' ? 'edit' : undefined,
    outputs,
    isOutputVisible: type === 'js' ? outputs.length > 0 : preRender,
  };

  if (index !== undefined) {
    cells.splice(index, 0, newCellData);
  } else {
    cells.push(newCellData);
  }

  const hasInitialOutput = type === 'js' && outputs.length > 0;
  updateOutputToggle(
    cellId,
    newCellData.isOutputVisible || false,
    hasInitialOutput,
  );

  editorInstance.onDidContentSizeChange(() => {
    const contentHeight = editorInstance.getContentHeight();
    const lineHeight = editorInstance
      .getOptions()
      .get(monaco.editor.EditorOption.lineHeight) as number;
    const newHeight = Math.max(lineHeight * 5, contentHeight);
    editorContainer.style.height = `${newHeight}px`;
    editorInstance.layout({
      width: editorContainer.clientWidth,
      height: newHeight,
    });
  });

  if (type === 'md') {
    outputDiv.addEventListener('dblclick', () => {
      const cell = cells.find((c) => c.id === cellId);
      if (cell && cell.mode === 'render') {
        runCell(cellId);
      }
    });

    outputDiv.style.cursor = preRender ? 'text' : 'default';
    if (preRender) {
      outputDiv.title = 'Double-click to edit';
    }
  }

  if (type === 'md' && preRender) {
    setTimeout(() => runCell(cellId), 0);
  }

  if (type === 'js' && outputs.length > 0) {
    renderOutputs(outputDiv, outputs);
  }
}

function deleteCell(cellId: string) {
  const idx = cells.findIndex((cell) => cell.id === cellId);
  if (idx !== -1) cells.splice(idx, 1);

  document.getElementById(`cell-container-${cellId}`)?.remove();

  if (monacoInstances[cellId]) {
    monacoInstances[cellId].dispose();
    delete monacoInstances[cellId];
  }
}

async function downloadNotebookAsJavaScript() {
  let content = '';

  cells.forEach((cell) => {
    const editor = monacoInstances[cell.id];
    const code = editor.getValue();

    if (cell.type === 'md') {
      const marker =
        cell.mode === 'render' ? '/* Markdown (render)' : '/* Markdown';
      content += `${marker}\n${code}\n*/\n\n`;
    } else {
      content += `// [CODE STARTS]\n${code}\n// [CODE ENDS]\n\n`;

      if (cell.outputs?.length > 0) {
        content += '/* Output Sample\n\n';
        cell.outputs.forEach((output) => {
          if (output.type === 'image') {
            const imgSrc = output.data.startsWith('data:')
              ? output.data
              : `data:${output.mime};base64,${output.data}`;
            // Sanitize image src before including in download content
            const sanitizedSrc = imgSrc.replace(/[<>"']/g, '');
            content += `<img src="${sanitizedSrc}" style="height:auto; width:100%;" />\n\n`;
          } else {
            // Sanitize output data to prevent HTML injection in download content
            const sanitizedOutput = String(output.data).replace(
              /[<>&"']/g,
              (match) => {
                const escapeMap: {[key: string]: string} = {
                  '<': '&lt;',
                  '>': '&gt;',
                  '&': '&amp;',
                  '"': '&quot;',
                  "'": '&#x27;',
                };
                return escapeMap[match] || match;
              },
            );
            content += `${sanitizedOutput}\n\n`;
          }
        });
        content += '*/\n\n';
      }
    }
  });

  const blob = new Blob([content.trim()], {type: 'text/javascript'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  setAnchorHref(a, url);
  const fileName =
    (notebookTitleElement?.textContent || 'notebook')
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase() + '.js';
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function downloadNotebookAsMarkdown() {
  let content = `# ${notebookTitleElement?.textContent || 'Notebook'}\n\n`;

  cells.forEach((cell) => {
    const editor = monacoInstances[cell.id];
    const code = editor.getValue();

    if (cell.type === 'md') {
      content += `${code}\n\n---\n\n`;
    } else {
      content += '```javascript\n';
      content += `${code}\n`;
      content += '```\n\n---\n\n';
    }
  });

  if (content.endsWith('---\n\n')) {
    content = content.slice(0, -5);
  }

  const blob = new Blob([content.trim()], {
    type: 'text/markdown;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  setAnchorHref(a, url);
  const fileName =
    (notebookTitleElement?.textContent || 'notebook')
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase() + '.md';
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function runAllCells() {
  for (const cell of cells) {
    if (cell.type === 'md') {
      continue;
    }
    await runCell(cell.id);
  }
}

const persistentScope: Record<string, unknown> = {};

async function runCell(cellId: string) {
  const cell = cells.find((c) => c.id === cellId);
  const editor = monacoInstances[cellId];
  const outputDiv = document.getElementById(
    `${cellId}_output`,
  ) as HTMLDivElement;
  const editorContainer = document.getElementById(
    `${cellId}_editor_container`,
  ) as HTMLDivElement;
  const cellElement = document.getElementById(`cell-container-${cellId}`);

  if (!cell || !editor || !outputDiv || !editorContainer || !cellElement) {
    console.error(`Could not run cell ${cellId}: missing dependencies`);
    return;
  }

  const code = editor.getValue();

  if (cell.type === 'md') {
    if (cell.mode === 'edit') {
      setElementInnerHtml(outputDiv, sanitizeHtml(md.render(code)));
      outputDiv.style.display = '';
      outputDiv.style.cursor = 'text';
      outputDiv.title = 'Double-click to edit';
      editorContainer.style.display = 'none';
      cellElement.classList.add('rendered-md');
      cell.mode = 'render';
      cell.isOutputVisible = true;
      updateOutputToggle(cellId, true, true);
    } else {
      outputDiv.style.display = 'none';
      outputDiv.style.cursor = 'default';
      outputDiv.title = '';
      editorContainer.style.display = '';
      cellElement.classList.remove('rendered-md');
      cell.mode = 'edit';
      cell.isOutputVisible = false;
      updateOutputToggle(cellId, false, true);
      editor.layout();
      editor.focus();
    }
    return;
  }

  setElementInnerHtml(outputDiv, sanitizeHtml(''));
  cell.outputs = [];

  const showOutput = () => {
    cell.isOutputVisible = true;
    updateOutputToggle(cellId, true, true);
    renderOutputs(outputDiv, cell.outputs);
  };

  const sandboxConsole = {
    log: (...args: unknown[]) => {
      const text = args
        .map((a) =>
          typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a),
        )
        .join(' ');
      cell.outputs.push({type: 'log', data: text});
      showOutput();
    },
    error: (...args: unknown[]) => {
      cell.outputs.push({type: 'error', data: args.join(' ')});
      showOutput();
    },
    image: (base64: string, mime = 'image/png') => {
      cell.outputs.push({type: 'image', data: base64, mime});
      showOutput();
    },
  };

  // Create a safe scope for the cell to avoid pollution of the global scope
  const cellScope: Record<string, unknown> = {};

  // Create AsyncFunction constructor without unsafe member access
  const AsyncFunction = (async () => {}).constructor as new (
    ...args: string[]
  ) => (...args: unknown[]) => Promise<unknown>;
  const fn = new AsyncFunction(
    'console',
    'fetch',
    'persistentScope',
    'cellScope',
    `
    try {
      ${code}
    } catch (e) {
      console.error(e);
    }
  `,
  );

  try {
    await fn(
      sandboxConsole,
      window.fetch.bind(window),
      persistentScope,
      cellScope,
    );
    markCellAsExecuted(cellId, code);
  } catch (e: unknown) {
    const errorMessage = e instanceof Error ? e.message : String(e);
    sandboxConsole.error('Uncaught:', errorMessage);
    markCellAsExecuted(cellId, code);
  }
}

function moveCell(cellId: string, direction: 'up' | 'down') {
  const cellIndex = cells.findIndex((c) => c.id === cellId);
  if (cellIndex === -1) return;

  const newIndex = direction === 'up' ? cellIndex - 1 : cellIndex + 1;
  if (newIndex < 0 || newIndex >= cells.length) return;

  const [movedCell] = cells.splice(cellIndex, 1);
  cells.splice(newIndex, 0, movedCell);

  const cellElement = document.getElementById(`cell-container-${cellId}`);
  const siblingElement = notebook?.children[newIndex] as
    | HTMLElement
    | undefined;

  if (notebook && cellElement) {
    if (direction === 'up') {
      notebook.insertBefore(cellElement, siblingElement || null);
    } else {
      notebook.insertBefore(cellElement, siblingElement?.nextSibling || null);
    }
  }
}

function restartKernel() {
  if (
    !confirm(
      'Are you sure you want to restart the kernel? All variables will be lost.',
    )
  ) {
    return;
  }
  for (const key in persistentScope) {
    if (Object.prototype.hasOwnProperty.call(persistentScope, key)) {
      delete persistentScope[key];
    }
  }
  cells.forEach((cell) => {
    if (cell.type === 'js') {
      cell.outputs = [];
      const outputDiv = document.getElementById(`${cell.id}_output`);
      if (outputDiv) {
        setElementInnerHtml(outputDiv, sanitizeHtml(''));
        updateOutputToggle(cell.id, false, false);
      }
    }
  });
  console.log('Kernel restarted.');
}

function closeAllDropdowns() {
  document.querySelectorAll('.menu-item').forEach((item) => {
    item.classList.remove('active');
  });
}

function getFocusedCell(): Cell | null {
  if (focusedCellId) {
    return cells.find((c) => c.id === focusedCellId) || null;
  }
  for (const cellId in monacoInstances) {
    if (Object.prototype.hasOwnProperty.call(monacoInstances, cellId)) {
      const editor = monacoInstances[cellId];
      if (editor && editor.hasTextFocus()) {
        focusedCellId = cellId;
        return cells.find((c) => c.id === cellId) || null;
      }
    }
  }
  if (cells.length > 0) {
    focusedCellId = cells[0].id;
    return cells[0];
  }
  return null;
}

function cutCell() {
  const cell = getFocusedCell();
  if (!cell) {
    alert('No cell selected to cut.');
    return;
  }
  const editor = monacoInstances[cell.id];
  const code = editor ? editor.getValue() : '';
  cellClipboard = {cellData: {...cell}, code};
  deleteCell(cell.id);
  console.log('Cell cut to clipboard.');
}

function copyCell() {
  const cell = getFocusedCell();
  if (!cell) {
    alert('No cell selected to copy.');
    return;
  }
  const editor = monacoInstances[cell.id];
  const code = editor ? editor.getValue() : '';
  cellClipboard = {cellData: {...cell}, code};
  console.log('Cell copied to clipboard.');
}

function pasteCell() {
  if (!cellClipboard) {
    alert('No cell in clipboard to paste.');
    return;
  }
  const focusedCell = getFocusedCell();
  let insertIndex = cells.length;
  if (focusedCell) {
    const focusedIndex = cells.findIndex((c) => c.id === focusedCell.id);
    insertIndex = focusedIndex + 1;
  }
  addCell(
    cellClipboard.code,
    cellClipboard.cellData.type,
    cellClipboard.cellData.type === 'md' &&
      cellClipboard.cellData.mode === 'render',
    cellClipboard.cellData.outputs || [],
    insertIndex,
  );
  console.log('Cell pasted from clipboard.');
}

function insertCellAbove(type: 'js' | 'md' = 'js') {
  const focusedCell = getFocusedCell();
  let insertIndex = 0;
  if (focusedCell) {
    const focusedIndex = cells.findIndex((c) => c.id === focusedCell.id);
    insertIndex = focusedIndex;
  }
  addCell('', type, false, [], insertIndex);
}

function insertCellBelow(type: 'js' | 'md' = 'js') {
  const focusedCell = getFocusedCell();
  let insertIndex = cells.length;
  if (focusedCell) {
    const focusedIndex = cells.findIndex((c) => c.id === focusedCell.id);
    insertIndex = focusedIndex + 1;
  }
  addCell('', type, false, [], insertIndex);
}

async function restartAndRunAll() {
  if (
    !confirm(
      'Are you sure you want to restart the kernel and run all cells? All variables will be lost.',
    )
  ) {
    return;
  }
  for (const key in persistentScope) {
    if (Object.prototype.hasOwnProperty.call(persistentScope, key)) {
      delete persistentScope[key];
    }
  }
  cells.forEach((cell) => {
    if (cell.type === 'js') {
      cell.outputs = [];
      const outputDiv = document.getElementById(`${cell.id}_output`);
      if (outputDiv) {
        setElementInnerHtml(outputDiv, sanitizeHtml(''));
        updateOutputToggle(cell.id, false, false);
      }
    }
  });
  console.log('Kernel restarted. Running all cells...');
  await runAllCells();
}

function markCellAsExecuted(cellId: string, content: string) {
  const cell = cells.find((c) => c.id === cellId);
  const cellElement = document.getElementById(`cell-container-${cellId}`);
  if (cell && cellElement) {
    cell.isExecuted = true;
    cell.lastExecutedContent = content;
    cellElement.classList.add('executed');
  }
}

function markCellAsUnexecuted(cellId: string) {
  const cell = cells.find((c) => c.id === cellId);
  const cellElement = document.getElementById(`cell-container-${cellId}`);
  if (cell && cellElement) {
    cell.isExecuted = false;
    cell.lastExecutedContent = undefined;
    cellElement.classList.remove('executed');
  }
}

function checkContentChanged(cellId: string, currentContent: string): boolean {
  const cell = cells.find((c) => c.id === cellId);
  return (
    !cell || !cell.isExecuted || cell.lastExecutedContent !== currentContent
  );
}

function newNotebook() {
  if (confirm('Are you sure you want to create a new notebook? All unsaved changes will be lost.')) {
    // Clear all existing cells
    [...cells].forEach(cell => deleteCell(cell.id));
    // Add a single empty code cell
    addCell('', 'js');
  }
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen();
  } else {
    if (document.exitFullscreen) {
      document.exitFullscreen();
    }
  }
}

function toggleLineNumbers() {
  lineNumbersVisible = !lineNumbersVisible;
  for (const cellId in monacoInstances) {
    monacoInstances[cellId].updateOptions({ lineNumbers: lineNumbersVisible ? 'on' : 'off' });
  }
}

Object.assign(window, {
  addCell: async (code = '', type: 'js' | 'md' = 'js') => {
    try {
      await addCell(code, type);
    } catch (error) {
      console.error('Failed to add cell:', error);
      alert(
        `Error adding cell: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
  deleteCell,
  runAllCells,
  runCell,
  moveCellUp: (cellId: string) => moveCell(cellId, 'up'),
  moveCellDown: (cellId: string) => moveCell(cellId, 'down'),
  restartKernel,
  cutCell,
  copyCell,
  pasteCell,
  insertCellAbove,
  insertCellBelow,
  restartAndRunAll,
});

(async () => {
  try {
    const yearSpan = document.getElementById('current-year');
    if (yearSpan) {
      yearSpan.textContent = new Date().getFullYear().toString();
    }

    const NOTEBOOK_URL = rawLink;

    // Initialize Monaco Editor with proper CSS and workers
    loader.config({
      paths: {'vs': 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs'},
    });

    monaco = await loader.init();

    monaco.editor.defineTheme('custom-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [],
      colors: {'editor.background': '#252526'},
    });

    // Add collapsible copyright cell before loading notebook content
    const copyrightContent = `

Licensed under the Apache License, Version 2.0 (the "License");

You may not use this file except in compliance with the License.
You may obtain a copy of the License at

https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software 

distributed under the License is distributed on an "AS IS" BASIS,

WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

See the License for the specific language governing permissions and

limitations under the License.`;

    const copyrightCellDiv = document.createElement('div');
    copyrightCellDiv.className = 'cell copyright-cell rendered-md';
    copyrightCellDiv.id = 'copyright-cell';

    const collapseToggle = document.createElement('div');
    collapseToggle.className = 'collapse-toggle output-toggle output';
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-chevron-down';

    const span = document.createElement('span');
    span.style.fontWeight = 'bold';
    span.style.fontSize = '1.17em';

    const h2 = document.createElement('h5');
    h2.style.margin = '0 0.4em 0 0.4em';
    h2.textContent = `Copyright ${new Date().getFullYear()} Google LLC.`;

    span.appendChild(h2);
    collapseToggle.appendChild(icon);
    collapseToggle.appendChild(span);
    collapseToggle.addEventListener('click', () => {
      const content = document.getElementById('copyright-content');
      const icon = collapseToggle.querySelector('i');
      if (content && icon) {
        if (content.style.display === 'none') {
          content.style.display = 'block';
          icon.className = 'fa-solid fa-chevron-up';
        } else {
          content.style.display = 'none';
          icon.className = 'fa-solid fa-chevron-down';
        }
      }
    });

    const copyrightContentDiv = document.createElement('div');
    copyrightContentDiv.id = 'copyright-content';
    copyrightContentDiv.className = 'output copyright-content';
    copyrightContentDiv.style.borderLeft = '3px solid #FFFFFF';
    copyrightContentDiv.style.paddingLeft = '1rem';
    copyrightContentDiv.style.marginLeft = '1.5rem';
    copyrightContentDiv.style.display = 'none';
    setElementInnerHtml(
      copyrightContentDiv,
      sanitizeHtml(md.render(copyrightContent)),
    );

    copyrightCellDiv.appendChild(collapseToggle);
    copyrightCellDiv.appendChild(copyrightContentDiv);
    notebook?.prepend(copyrightCellDiv);

    const inserter = document.createElement('div');
    inserter.id = 'cell-inserter';
    inserter.style.display = 'none';

    // Line 1
    const line1 = document.createElement('div');
    line1.className = 'inserter-line';

    // Buttons container
    const buttonContainer = document.createElement('div');
    buttonContainer.className = 'inserter-buttons';

    // Add Code Button
    const addCodeBtn = document.createElement('button');
    addCodeBtn.id = 'add-code-btn';
    addCodeBtn.title = 'Add Code Cell';
    const addCodeIcon = document.createElement('i');
    addCodeIcon.className = 'fa-solid fa-plus';
    addCodeBtn.appendChild(addCodeIcon);
    addCodeBtn.appendChild(document.createTextNode(' Code'));
    addCodeBtn.addEventListener('click', () => {
      const index = Number(inserter.dataset.index || '0');
      addCell('', 'js', false, [], index);
    });

    // Add Text Button
    const addTextBtn = document.createElement('button');
    addTextBtn.id = 'add-text-btn';
    addTextBtn.title = 'Add Markdown Cell';
    const addTextIcon = document.createElement('i');
    addTextIcon.className = 'fa-solid fa-plus';
    addTextBtn.appendChild(addTextIcon);
    addTextBtn.appendChild(document.createTextNode(' Text'));
    addTextBtn.addEventListener('click', () => {
      const index = Number(inserter.dataset.index || '0');
      addCell('', 'md', false, [], index);
    });

    buttonContainer.appendChild(addCodeBtn);
    buttonContainer.appendChild(addTextBtn);

    // Line 2
    const line2 = document.createElement('div');
    line2.className = 'inserter-line';

    // Assemble the complete inserter element
    inserter.appendChild(line1);
    inserter.appendChild(buttonContainer);
    inserter.appendChild(line2);

    // Add it to the notebook
    notebook?.appendChild(inserter);

    // --- PDF to Audio Feature ---
    const pdfModal = document.getElementById(
      'pdf-to-audio-modal',
    ) as HTMLDivElement;
    const processPdfBtn = document.getElementById(
      'process-pdf-btn',
    ) as HTMLButtonElement;
    const fileInput = document.getElementById(
      'pdf-file-input',
    ) as HTMLInputElement;
    const voiceSelect = document.getElementById(
      'voice-select',
    ) as HTMLSelectElement;
    const previewVoiceBtn = document.getElementById(
      'preview-voice-btn',
    ) as HTMLButtonElement;
    const rateSlider = document.getElementById('rate-slider') as HTMLInputElement;
    const rateValue = document.getElementById('rate-value') as HTMLSpanElement;
    const pitchSlider = document.getElementById('pitch-slider') as HTMLInputElement;
    const pitchValue = document.getElementById('pitch-value') as HTMLSpanElement;
    const statusContainer = document.getElementById(
      'status-container',
    ) as HTMLDivElement;
    const audioControls = document.getElementById(
      'audio-controls',
    ) as HTMLDivElement;
    const playBtn = document.getElementById('play-btn') as HTMLButtonElement;
    const pauseBtn = document.getElementById('pause-btn') as HTMLButtonElement;
    const resumeBtn = document.getElementById('resume-btn') as HTMLButtonElement;
    const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;

    let cleanedText = '';
    let utterance: SpeechSynthesisUtterance | null = null;
    const ai = new GoogleGenAI({apiKey: process.env.API_KEY as string});

    pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@4.5.136/build/pdf.worker.mjs`;

    function openPdfToAudioModal() {
      pdfModal.style.display = 'flex';
      populateVoices();
    }

    function closePdfToAudioModal() {
      speechSynthesis.cancel();
      pdfModal.style.display = 'none';
      resetModalState();
    }

    function resetModalState() {
      fileInput.value = '';
      processPdfBtn.disabled = true;
      statusContainer.textContent = '';
      audioControls.style.display = 'none';
      playBtn.style.display = 'inline-flex';
      pauseBtn.style.display = 'none';
      resumeBtn.style.display = 'none';
      cleanedText = '';
      if (rateSlider) rateSlider.value = '1';
      if (pitchSlider) pitchSlider.value = '1';
      if (rateValue) rateValue.textContent = '1.0';
      if (pitchValue) pitchValue.textContent = '1.0';
    }

    function populateVoices() {
      const voices = speechSynthesis.getVoices();
      // Voices may not be loaded immediately. If the list is empty, don't clear it,
      // as it might be populated later by onvoiceschanged.
      if (voices.length === 0) {
        return;
      }

      voiceSelect.innerHTML = '';

      const languageGroups = voices.reduce((groups, voice) => {
        const lang = voice.lang;
        if (!groups[lang]) {
          groups[lang] = [];
        }
        groups[lang].push(voice);
        return groups;
      }, {} as Record<string, SpeechSynthesisVoice[]>);

      const langDisplayNames = new Intl.DisplayNames(['en'], {type: 'language'});

      // Sort language codes alphabetically
      const sortedLangs = Object.keys(languageGroups).sort((a, b) =>
        a.localeCompare(b),
      );

      for (const lang of sortedLangs) {
        const group = document.createElement('optgroup');
        let langName;
        try {
          // Get the display name for the language part, e.g., "English" from "en-US"
          langName = langDisplayNames.of(lang.split('-')[0]);
        } catch (e) {
          langName = lang;
        }

        // Add the full language code for specificity, e.g., "English (en-US)"
        group.label = `${langName} (${lang})`;

        const voicesInGroup = languageGroups[lang];
        voicesInGroup.forEach((voice) => {
          const option = document.createElement('option');
          // The voice name is often descriptive enough (e.g., "Google UK English Female")
          // so we don't need to add the language again.
          option.textContent = voice.name;
          option.setAttribute('data-name', voice.name);
          group.appendChild(option);
        });
        voiceSelect.appendChild(group);
      }
    }

    populateVoices();
    if (speechSynthesis.onvoiceschanged !== undefined) {
      speechSynthesis.onvoiceschanged = populateVoices;
    }

    async function processPDF() {
      if (!fileInput.files || fileInput.files.length === 0) return;
      const file = fileInput.files[0];

      try {
        speechSynthesis.cancel();
        processPdfBtn.disabled = true;
        audioControls.style.display = 'none';
        statusContainer.textContent = 'Extracting text from PDF...';

        const rawText = await extractTextFromPdf(file);

        statusContainer.textContent = 'Cleaning up text with Gemini...';
        cleanedText = await cleanTextWithGemini(rawText);

        statusContainer.textContent = 'Ready to play.';
        audioControls.style.display = 'flex';
      } catch (error) {
        console.error('Error processing PDF:', error);
        statusContainer.textContent = `Error: ${error instanceof Error ? error.message : 'Unknown error'}`;
      } finally {
        processPdfBtn.disabled = false;
      }
    }

    async function extractTextFromPdf(file: File): Promise<string> {
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument(arrayBuffer).promise;
      let fullText = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const textContent = await page.getTextContent();
        fullText +=
          textContent.items
            .map((item) => ('str' in item ? item.str : ''))
            .join(' ') + '\n';
      }
      return fullText;
    }

    async function cleanTextWithGemini(rawText: string): Promise<string> {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `You are a text processing assistant. Your task is to take the raw text extracted from a PDF and clean it up for a text-to-speech engine. Please perform the following actions:
1. Remove all page numbers, headers, and footers.
2. Correct sentence breaks that may have been split across lines or pages.
3. Remove any irrelevant artifacts from the PDF conversion, such as weird characters or formatting markers.
4. Do not summarize or change the core content. Just clean it for narration.
Return only the cleaned text, with no preamble or explanation.
Here is the text:\n\n${rawText}`,
        });
        return response.text;
      } catch (error) {
        console.error('Error cleaning text with Gemini:', error);
        alert('Failed to clean text with Gemini. Using raw text instead.');
        return rawText; // Fallback to raw text
      }
    }

    function playAudio() {
      if (!cleanedText) return;

      speechSynthesis.cancel(); // Cancel any previous speech

      const selectedOption = voiceSelect.options[voiceSelect.selectedIndex];
      const voiceName = selectedOption.getAttribute('data-name');
      const voices = speechSynthesis.getVoices();
      const voice = voices.find((v) => v.name === voiceName);

      utterance = new SpeechSynthesisUtterance(cleanedText);
      if (voice) {
        utterance.voice = voice;
      }

      utterance.rate = parseFloat(rateSlider.value);
      utterance.pitch = parseFloat(pitchSlider.value);

      utterance.onstart = () => {
        playBtn.style.display = 'none';
        pauseBtn.style.display = 'inline-flex';
        resumeBtn.style.display = 'none';
      };

      utterance.onpause = () => {
        pauseBtn.style.display = 'none';
        resumeBtn.style.display = 'inline-flex';
      };

      utterance.onresume = () => {
        resumeBtn.style.display = 'none';
        pauseBtn.style.display = 'inline-flex';
      };

      utterance.onend = () => {
        playBtn.style.display = 'inline-flex';
        pauseBtn.style.display = 'none';
        resumeBtn.style.display = 'none';
        utterance = null;
      };

      speechSynthesis.speak(utterance);
    }
    
    function previewVoice() {
      speechSynthesis.cancel(); // Stop any current speech

      const selectedOption = voiceSelect.options[voiceSelect.selectedIndex];
      if (!selectedOption) return;

      const voiceName = selectedOption.getAttribute('data-name');
      const voices = speechSynthesis.getVoices();
      const voice = voices.find((v) => v.name === voiceName);

      const previewUtterance = new SpeechSynthesisUtterance(
        'Hello, this is a preview of the selected voice.',
      );

      if (voice) {
        previewUtterance.voice = voice;
      }
      previewUtterance.rate = parseFloat(rateSlider.value);
      previewUtterance.pitch = parseFloat(pitchSlider.value);

      previewUtterance.onerror = (event) => {
        console.error('Speech synthesis error:', event.error);
        statusContainer.textContent = `Error previewing voice: ${event.error}`;
      };

      speechSynthesis.speak(previewUtterance);
    }

    document
      .getElementById('close-modal-btn')
      ?.addEventListener('click', closePdfToAudioModal);
    fileInput?.addEventListener('change', () => {
      processPdfBtn.disabled = !fileInput.files || fileInput.files.length === 0;
      resetModalState();
      if (fileInput.files && fileInput.files.length > 0) {
        processPdfBtn.disabled = false;
      }
    });
    processPdfBtn?.addEventListener('click', processPDF);
    previewVoiceBtn?.addEventListener('click', previewVoice);
    playBtn?.addEventListener('click', playAudio);
    pauseBtn?.addEventListener('click', () => speechSynthesis.pause());
    resumeBtn?.addEventListener('click', () => speechSynthesis.resume());
    stopBtn?.addEventListener('click', () => speechSynthesis.cancel());

    rateSlider?.addEventListener('input', () => {
      if (rateValue) {
        rateValue.textContent = parseFloat(rateSlider.value).toFixed(1);
      }
    });
    pitchSlider?.addEventListener('input', () => {
      if (pitchValue) {
        pitchValue.textContent = parseFloat(pitchSlider.value).toFixed(1);
      }
    });

    const menuEvents: Array<[string, () => void]> = [
      ['new-btn', newNotebook],
      ['export-js-btn', downloadNotebookAsJavaScript],
      ['export-md-btn', downloadNotebookAsMarkdown],
      ['github-btn', () => windowOpen(window, NOTEBOOK_URL, '_blank')],
      ['cut-cell-btn', cutCell],
      ['copy-cell-btn', copyCell],
      ['paste-cell-btn', pasteCell],
      ['toggle-fullscreen-btn', toggleFullscreen],
      ['toggle-line-numbers-btn', toggleLineNumbers],
      ['insert-code-btn', () => insertCellBelow('js')],
      ['insert-md-btn', () => insertCellBelow('md')],
      ['insert-code-above-btn', () => insertCellAbove('js')],
      ['insert-md-above-btn', () => insertCellAbove('md')],
      ['run-all-btn', runAllCells],
      ['restart-kernel-btn', restartKernel],
      ['restart-run-all-btn', restartAndRunAll],
      ['pdf-to-audio-btn', openPdfToAudioModal],
    ];

    menuEvents.forEach(([id, handler]) => {
      document.getElementById(id)?.addEventListener('click', () => {
        handler();
        closeAllDropdowns();
      });
    });

    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const isMenuButton = target.closest('.menu-button');

      // Close all menus if the click is outside any menu item
      if (!target.closest('.menu-item')) {
        closeAllDropdowns();
        return;
      }

      // Handle toggling the clicked menu
      if (isMenuButton) {
        const parentMenuItem = isMenuButton.closest('.menu-item');
        const wasActive = parentMenuItem?.classList.contains('active');

        // First, close all menus
        closeAllDropdowns();

        // If the clicked menu was not already active, open it
        if (!wasActive) {
          parentMenuItem?.classList.add('active');
        }
      }
    });

    const response = await fetch(NOTEBOOK_URL);
    if (!response.ok) {
      throw new Error(`Failed to fetch notebook: ${response.statusText}`);
    }
    const cellsData = parseNotebookFile(await response.text());
    if (!Array.isArray(cellsData) || cellsData.length === 0) {
      console.warn(
        'Notebook file is empty or contains no valid cells. Initializing with an empty code cell.',
      );
      await addCell('', 'js');
    } else {
      for (const cellData of cellsData) {
        await addCell(
          cellData.code,
          cellData.type,
          cellData.mode === 'render',
          cellData.outputs || [],
        );
      }
    }

    notebook.addEventListener('mousemove', (e) => {
      const cellElements = Array.from(notebook.getElementsByClassName('cell'));
      const y = e.clientY;
      let closestGapIndex = 0;
      let smallestDistance = Infinity;
      if (cellElements.length > 0) {
        const firstCellRect = (
          cellElements[0] as HTMLElement
        ).getBoundingClientRect();
        const distToFirst = Math.abs(y - firstCellRect.top);
        if (distToFirst < smallestDistance) {
          smallestDistance = distToFirst;
          closestGapIndex = 0;
        }
      } else {
        smallestDistance = 24;
        closestGapIndex = 0;
      }
      cellElements.forEach((cell, i) => {
        const rect = (cell as HTMLElement).getBoundingClientRect();
        const distance = Math.abs(y - rect.bottom);
        if (distance < smallestDistance) {
          smallestDistance = distance;
          closestGapIndex = i + 1;
        }
      });
      if (smallestDistance < 25) {
        let topPosition = 0;
        if (cellElements.length === 0) {
          topPosition =
            notebook.getBoundingClientRect().top +
            window.scrollY -
            inserter.offsetHeight / 2;
        } else if (closestGapIndex === 0) {
          topPosition =
            (cellElements[0] as HTMLElement).offsetTop -
            inserter.offsetHeight / 2;
        } else if (closestGapIndex > 0 && cellElements[closestGapIndex - 1]) {
          const targetCell = cellElements[closestGapIndex - 1] as HTMLElement;
          topPosition =
            targetCell.offsetTop +
            targetCell.offsetHeight -
            inserter.offsetHeight / 2;
        }
        inserter.style.top = `${Math.max(0, topPosition)}px`;
        inserter.dataset.index = `${closestGapIndex}`;
        inserter.style.display = 'flex';
      } else {
        inserter.style.display = 'none';
      }
    });
    notebook.addEventListener('mouseleave', (e) => {
      if (
        e.relatedTarget &&
        (e.relatedTarget as HTMLElement).closest &&
        (e.relatedTarget as HTMLElement).closest('#cell-inserter')
      ) {
        return;
      }
      inserter.style.display = 'none';
    });
    inserter.addEventListener('mouseleave', (e) => {
      if (
        e.relatedTarget === notebook ||
        (e.relatedTarget as HTMLElement).closest('.cell')
      ) {
        return;
      }
      inserter.style.display = 'none';
    });

    // this is used to drag and drop cells
    // tslint:disable-next-line:no-unused-expression
    new Sortable(notebook, {
      animation: 150,
      handle: '.drag-handle',
      onEnd: (evt: SortableEvent) => {
        if (
          evt.oldIndex !== undefined &&
          evt.newIndex !== undefined &&
          evt.oldIndex !== evt.newIndex
        ) {
          const [movedItem] = cells.splice(evt.oldIndex, 1);
          cells.splice(evt.newIndex, 0, movedItem);
        }
      },
    });
  } catch (error) {
    // A catch block handles the error and prevents it from propagating.
    // We pass it to our centralized handler to trigger the UI.
    handleError(error, 'app initialization');
  }
})();

export {};