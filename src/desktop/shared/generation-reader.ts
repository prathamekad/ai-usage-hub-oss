/** Fixture read-side transport contract. The UI publishes only the complete
 * reconstructed object; callers must separately validate the dashboard DTO.
 * Does not automatically retry failed or unclassified transport requests.
 */
export interface GenerationSection {name:string;kind:'array'|'value';count:number;pageCount:number}
export interface GenerationHead {generation:number;generatedAt:string;range:{from:string;to:string};sections:readonly GenerationSection[]}
export interface GenerationPage {generation:number;section:string;page:number;value:unknown}
export interface GenerationTransport {
 head():Promise<GenerationHead|null>;
 readPage(generation:number,section:string,page:number):Promise<GenerationPage>;
}
const key=/^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const safeKey=(s:string)=>key.test(s)&&s!=='constructor'&&s!=='prototype';
const MAX_PAGES=4096, MAX_SECTIONS=128, MAX_BYTES=32*1024*1024, MAX_PAGE_BYTES=256*1024;
const encoder=new TextEncoder();
const integer=(n:number,min:number,max:number)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const fail=():never=>{throw new Error('Invalid generation response');};
export async function readCompleteGeneration(transport:GenerationTransport,signal?:AbortSignal):Promise<{head:GenerationHead;snapshot:Record<string,unknown>}|null>{
 const check=()=>{if(signal?.aborted)throw new Error('Generation read cancelled');};
 check();const head=await transport.head();check();if(head===null)return null;
 if(!integer(head.generation,1,Number.MAX_SAFE_INTEGER)||!Array.isArray(head.sections)||head.sections.length>MAX_SECTIONS||head.sections.length===0)fail();
 const sections=new Set<string>(),roots=new Map<string,boolean>();let pages=0;
 for(const s of head.sections){
  if(typeof s.name!=='string')fail();
  const parts=s.name.split('.');
  if(parts.length>2||!parts.every(safeKey)||sections.has(s.name))fail();
  const root=parts[0]!,nested=parts.length===2;
  if(roots.has(root)&&roots.get(root)!==nested)fail();
  roots.set(root,nested);sections.add(s.name);
  if(!integer(s.pageCount,1,MAX_PAGES)||!integer(s.count,0,MAX_PAGES*200)||!['array','value'].includes(s.kind))fail();
  if(s.kind==='value'&&(s.pageCount!==1||s.count!==1))fail();
  if(s.kind==='array'&&(s.count>s.pageCount*200||s.pageCount>Math.max(1,s.count)))fail();
  pages+=s.pageCount;if(pages>MAX_PAGES)fail();
 }
 const output:Record<string,unknown>=Object.create(null);
 let total=0;
 for(const s of head.sections){
  const rows:unknown[]=[];let single:unknown;
  for(let i=0;i<s.pageCount;i++){
   check();const p=await transport.readPage(head.generation,s.name,i);check();
   if(p.generation!==head.generation||p.section!==s.name||p.page!==i)fail();
   const serialized=JSON.stringify(p.value);
   if(typeof serialized!=='string')fail();
   const n=encoder.encode(serialized).length;total+=n;if(n>MAX_PAGE_BYTES||total>MAX_BYTES)fail();
   if(s.kind==='array'){
    if(!Array.isArray(p.value))throw new Error('Invalid generation response');
    if(p.value.length>200||(p.value.length===0&&s.count!==0))fail();
    rows.push(...p.value);
    if(rows.length>s.count)fail();
   }else single=p.value;
  }
  if(s.kind==='array'&&rows.length!==s.count)fail();
  const parts=s.name.split('.'),value=s.kind==='array'?rows:single,root=parts[0]!;
  if(parts.length===2){const parent=(output[root]??=Object.create(null)) as Record<string,unknown>;parent[parts[1]!]=value;}
  else output[root]=value;
 }
 const latest=await transport.head();check();
 if(latest?.generation!==head.generation||JSON.stringify(latest)!==JSON.stringify(head))throw new Error('Generation changed; discard incomplete read');
 const metadata=output.metadata as {generatedAt?:string;range?:{from?:string;to?:string}}|undefined;
 if(metadata?.generatedAt!==head.generatedAt||metadata?.range?.from!==head.range.from||metadata?.range?.to!==head.range.to)fail();
 return {head,snapshot:output};
}