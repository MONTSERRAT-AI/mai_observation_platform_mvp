/** Isolated UI harness: real components, synthetic data, no database or live actions.
 * Shared by regression tests and browser review. Next routing/actions alone are stubbed. */
import { build } from 'esbuild';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export async function bundleInbox({ outfile, platform = 'node', entry = resolve(root, 'test/ui/inbox/exports.ts') }) {
  await build({ entryPoints: [entry], outfile, bundle: true, platform, format: platform === 'node' ? 'cjs' : 'iife', jsx: 'automatic',
    tsconfig: resolve(root, 'web/tsconfig.json'), nodePaths: [resolve(root, 'web/node_modules')],
    external: platform === 'node' ? ['react', 'react/*', 'react-dom/*'] : [],
    plugins: [{ name: 'isolated-inbox', setup(b) {
      b.onResolve({ filter: /^(next\/(navigation|link)|@\/lib\/(sendActions|inboxActions|quickReplyActions|templateActions)|\.\/CustomerDetailsPanel)$/ }, args => ({ path: args.path, namespace: 'inbox-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'inbox-stub' }, args => {
        const path = args.path;
        let contents;
        if (path === 'next/navigation') contents = `export const usePathname = () => '/clients/test/inbox';
          export const useSearchParams = () => new URLSearchParams(globalThis.__inboxQA?.query ?? 'workflow=test-flow');
          const router = { push: (href) => globalThis.__inboxQA?.navigate?.(href), refresh(){} };
          export const useRouter = () => router;`;
        else if (path === 'next/link') contents = `import React from 'react'; export default function Link({href, scroll, children, ...props}) {return <a href={href} {...props}>{children}</a>}`;
        else if (path.endsWith('CustomerDetailsPanel')) contents = `export function CustomerDetailsPanel(){return null}`;
        else if (path.endsWith('quickReplyActions')) contents = `export const loadQuickReplies = async (...args) => globalThis.__inboxQA?.quickReplies?.(...args) ?? ({ok:true,replies:[],canManage:false});`;
        else if (path.endsWith('templateActions')) contents = `const unavailable = async (...args) => globalThis.__inboxQA?.templates?.(...args) ?? ({ok:false,error:'No hay cuenta oficial de prueba'});
          export const loadTemplateSelectorAction=unavailable;export const loadTemplateCatalogAction=unavailable;export const refreshTemplateCatalogAction=unavailable;export const sendTemplateAction=unavailable;`;
        else if (path.endsWith('sendActions')) contents = `export const sendMessageAction = (...args) => globalThis.__inboxQA.send(...args);
          export const retrySendAction = (...args) => globalThis.__inboxQA.retry(...args);`;
        else contents = `const unavailable = async () => ({ok:false,error:'Acción de prueba desactivada'});
          export const takeConversationAction = (...args)=>globalThis.__inboxQA?.take?.(...args)??unavailable(); export const returnConversationToBotAction = (...args)=>globalThis.__inboxQA?.return?.(...args)??unavailable(); export const dismissConversationAction = (...args)=>globalThis.__inboxQA?.dismiss?.(...args)??unavailable();`;
        return { contents, loader: 'tsx', resolveDir: resolve(root, 'web') };
      });
    }}],
  });
}
