import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import webpack from 'webpack';
import tailwind from '@tailwindcss/postcss';
const root=path.dirname(fileURLToPath(import.meta.url));
const out=path.join(root,'frontend-dist');
const cfg={mode:'production',target:'web',entry:{app:path.join(root,'renderer.tsx'),monitor:path.join(root,'monitor-renderer.tsx')},output:{path:out,filename:'[name].js',publicPath:'./',clean:true},devtool:false,module:{rules:[
{test:/\.tsx?$/,exclude:/node_modules/,use:{loader:'ts-loader',options:{transpileOnly:true,compilerOptions:{module:'esnext',moduleResolution:'bundler',jsx:'react-jsx',isolatedModules:true,esModuleInterop:true,noEmit:false,allowImportingTsExtensions:false}}}},
{test:/\.css$/,use:['style-loader','css-loader',{loader:'postcss-loader',options:{postcssOptions:{config:false,plugins:[tailwind({base:path.dirname(root)})]}}}]},
{test:/\.(woff2?|ttf|otf)$/i,type:'asset/resource',generator:{filename:'fonts/[name][ext]'}}
]},resolve:{extensions:['.js','.ts','.tsx','.json'],extensionAlias:{'.ts':['.ts','.tsx','.js']},fullySpecified:false},performance:{hints:false}};
await new Promise((resolve,reject)=>webpack(cfg,(err,stats)=>err||!stats||stats.hasErrors()?reject(err||Error(stats?.toString({errors:true,warnings:false})||'build failed')):resolve(stats)));
fs.writeFileSync(path.join(out,'index.html'),'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Usage Hub V3 prototype</title></head><body><div id="root"></div><script src="app.js"></script></body></html>');
fs.writeFileSync(path.join(out,'monitor.html'),'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live performance</title></head><body><div id="root"></div><script src="monitor.js"></script></body></html>');
console.log('V3 isolated renderer built:',fs.statSync(path.join(out,'app.js')).size,'bytes');
