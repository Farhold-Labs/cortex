// Same input through the app's real renderer and real sanitizer config, under two DOMPurify versions.
import { createRequire } from 'module'; import fs from 'fs'; import path from 'path'; import { pathToFileURL } from 'url'; import crypto from 'crypto';
const W=process.argv[2], OLD=process.argv[3], req=createRequire(W+'/client/package.json'); const {JSDOM}=req('jsdom');
const mk=d=>{const r=createRequire(d+'/package.json');const f=r(d+'/dist/purify.cjs.js');return (f.default||f)(new JSDOM('').window)};
const A=mk(OLD),B=mk(W+'/client/node_modules/dompurify');
const src=fs.readFileSync(W+'/client/src/utils/html.js','utf8');const cfg=new Function('return '+src.match(/sanitize\(html \|\| '', (\{[\s\S]*?\n  \})\)/)[1]);
const md=await import(pathToFileURL(W+'/client/src/utils/markdown.js'));const render=md.renderMarkdown||md.default;
const inputs=['**b** *i* ~~s~~ `c`','# h\n## h2\n- a\n- b\n1. x\n2. y\n> quote','```js\nlet a = "<b>";\n```','[l](https://example.com) https://e.com/?a=1&b=2','<p>a<br><strong>b</strong><em>c</em></p><code>d</code><pre>e</pre>',
'<img src="/uploads/a.png" alt="x" width="10" onerror="alert(1)">','<video controls playsinline src="/api/media/a.mp4" poster="p.png" autoplay></video>','<a href="/uploads/f.pdf" download="f.pdf" target="_blank" rel="noopener" data-filename="f">f</a>','<span class="m" data-user-id="u1">@zoe</span>',
'<script>alert(1)</script><svg onload=alert(1)><math><mi xlink:href="data:x"></mi></math></svg>','<a href="javascript:alert(1)">x</a><iframe src="//e"></iframe><object data=x></object>','<style>*{}</style><form><input><button>b</button><textarea>t</textarea><select><option>o</select></form>',
"<form><div>{</form><form>{constructor.constructor('alert(1)')()}</form>}",'{{7*7}} ${1} <% x %> {a} }}','<textarea><img src=x onerror=alert(1)></textarea><title><b>x</b></title>','<x-foo is="y">c</x-foo><svg><x-foo></x-foo></svg>','<table><tr><td>1</td></tr></table><details open><summary>s</summary>t</details>','a\u0000b &amp; &lt;b&gt; "q" \'s\' 🙂','<noscript><p title="</noscript><img src=x onerror=alert(1)>">','<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">'];
let same=0,bad=0;const h=crypto.createHash('sha256');
for(const i of inputs)for(const t of [i,render(i)]){const a=A.sanitize(t,cfg()),b=B.sanitize(t,cfg());h.update(b);if(a===b)same++;else{bad++;console.log('DIFF',JSON.stringify(i),'\n  ',a,'\n  ',b)}
 const d=new JSDOM('<div>').window.document.querySelector('div');d.innerHTML=b;if(d.querySelector('script,iframe,object,style,form,input,textarea,select,button')||[...d.querySelectorAll('*')].some(e=>[...e.attributes].some(x=>/^on/i.test(x.name)||/^\s*javascript:/i.test(x.value)))){bad++;console.log('UNSAFE',b)}}
console.log(A.version,'->',B.version,'| inputs',inputs.length,'x2 | identical',same,'| different or unsafe',bad,'| config uses SAFE_FOR_TEMPLATES/IN_PLACE/CUSTOM_ELEMENT_HANDLING:',/SAFE_FOR_TEMPLATES|IN_PLACE|CUSTOM_ELEMENT/.test(src));
// the advisory's own proof, to show what 3.5.0 changes
const poc="<form><div>{</form><form>{constructor.constructor('alert(1)')()}</form>}";for(const P of [A,B]){const d=new JSDOM('<div>').window.document.querySelector('div');d.innerHTML=P.sanitize(poc,{SAFE_FOR_TEMPLATES:true});console.log('advisory proof on',P.version,'with SAFE_FOR_TEMPLATES: live expression =',/\{\{/.test(d.textContent))}
process.exit(bad?1:0);
