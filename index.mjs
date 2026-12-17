export {createHandler,sessionCwd} from './src/host.mjs';
import {createHandler} from './src/host.mjs';
import {RPC_CHANNEL} from './src/protocol.mjs';
export const name='dsh-code-report';
// agentDefaultModel is deliberately optional; the handler uses ctx.get when previewing.
export const inject=['connection','webServer','sessions','sessionPersistence','llm'];
export function apply(ctx){
  const connection=ctx.connection;
  const handle=createHandler(ctx);
  // Older hosts need the plugin's webServer injection when registering the route.
  if(typeof connection.rpc?.handle==='function' && typeof connection.authorizeIndex!=='function'){
    connection.rpc.handle(RPC_CHANNEL,(endpoint,payload,signal,peer)=>{
      if(peer?.principal?.kind!=='owner')return {ok:false,error:{code:'code-report/forbidden',message:'Code Report requires the local owner.',details:{}}};
      return handle(endpoint,payload,signal);
    });
  }else connection.register(ctx,RPC_CHANNEL,handle);
}
