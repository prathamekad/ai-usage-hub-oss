import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as jsx from 'react/jsx-runtime';
import ts from 'typescript';

const file = new URL('./src/desktop/renderer/neon/CommandPalette.tsx', import.meta.url);
const {outputText} = ts.transpileModule(readFileSync(file, 'utf8'), {fileName: file.pathname, compilerOptions:{
  module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.ReactJSX, target:ts.ScriptTarget.ES2022,
}});

test('arrow navigation from a focused result moves Enter activation to the highlighted result', () => {
  const state = [], refs = [], actions = [];
  let s, r;
  const doc = {activeElement: null};
  const require = id => {
    if (id === 'react/jsx-runtime') return jsx;
    if (id === './theme.ts') return {getTheme: () => ({})};
    if (id === 'lucide-react') return {Search: () => null};
    if (id === 'react') return {
      useState(initial) {
        const i = s++;
        if (!(i in state)) state[i] = initial;
        return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
      },
      useRef(initial) { return refs[r++] ??= {current: initial}; },
      useEffect() {},
    };
    throw Error(`Unexpected require ${id}`);
  };
  const exports = {};
  new Function('require','exports','document',outputText)(require,exports,doc);
  const props = {open:true, isDark:true, navItems:[{id:'overview',label:'Overview'},{id:'usage',label:'Usage'}], extraEntries:[], onNavigate:id=>actions.push(id), onClose(){}};
  const render = () => { s = 0; r = 0; return exports.CommandPalette(props); };
  const tree = render();
  const resultElements = tree.props.children.props.children[1].props.children;
  const buttons = resultElements.map(el => ({
    focus() { doc.activeElement = this; el.props.onFocus?.(); }, click:el.props.onClick,
  }));
  refs[0].current = {isConnected:true};
  refs[1].current = {querySelectorAll:() => buttons};
  buttons[0].focus();
  tree.props.onKeyDown({key:'ArrowDown',target:doc.activeElement,preventDefault(){}});
  const after = render().props.children.props.children[1].props.children;
  assert.equal(after[1].props['data-highlighted'], true);
  assert.equal(doc.activeElement, buttons[1]);
  doc.activeElement.click(); // Default Enter activation on a focused native button.
  assert.deepEqual(actions,['usage']);
});
