const https=require('node:https');const dns=require('node:dns');
const {Resolver}=require('node:dns').promises;const resolver=new Resolver();resolver.setServers(['1.1.1.1','8.8.8.8']);
let cached=null;
async function cloudAddress(){if(cached&&cached.expires>Date.now())return cached.addresses;const addresses=await resolver.resolve4('cloud.bdprk.com');cached={addresses,expires:Date.now()+60000};return addresses;}
const agent=new https.Agent({keepAlive:true,lookup(host,options,callback){if(host!=='cloud.bdprk.com')return dns.lookup(host,options,callback);cloudAddress().then(addresses=>{const all=addresses.map(address=>({address,family:4}));if(options.all)callback(null,all);else callback(null,all[0].address,4)},callback)}});
module.exports=function cloudFetch(input,options={}){
 const url=new URL(input);if(!['www.bdprk.com','bdprk.com','cloud.bdprk.com'].includes(url.hostname))throw Error('Untrusted cloud origin');url.hostname='cloud.bdprk.com';
 return new Promise((resolve,reject)=>{const request=https.request(url,{method:options.method||'GET',headers:options.headers,agent,signal:options.signal||AbortSignal.timeout(30000)},response=>{const chunks=[];let size=0;response.on('data',chunk=>{size+=chunk.length;if(size>4*1024*1024){request.destroy(Error('Cloud response too large'));return}chunks.push(chunk)});response.on('error',reject);response.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:response.headers})))});request.on('error',reject);if(options.body)request.write(options.body);request.end()});
};
