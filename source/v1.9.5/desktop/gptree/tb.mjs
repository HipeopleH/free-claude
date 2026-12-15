import { buildTurn } from "../bridge/src/render.mjs";
const messages=[{role:"system",content:"You are FreeClaude Code."},{role:"user",content:"List the files in the current folder using a tool."},{role:"assistant",content:"",tool_calls:[{id:"call_1",type:"function",function:{name:"bash",arguments:"{\"command\":\"dir\"}"}}]},{role:"tool",tool_call_id:"call_1",name:"bash",content:"LICENSE\nREADME.md\nbridge.mjs"}];
const shaped=messages.map((message)=>{ if(!Array.isArray(message?.tool_calls)||!message.tool_calls.length)return message; const calls=message.tool_calls.map((call)=>{let args=call?.function?.arguments??{}; if(typeof args==="string"){try{args=JSON.parse(args)}catch{args={value:args}}} return JSON.stringify({tool:call?.function?.name??"tool",arguments:args});}); return {...message,content:[message.content,...calls].filter(Boolean).join("\n"),tool_calls:undefined};});
const t=buildTurn(shaped,{system:"",preamble:"PREAMBLE\n{\"tool\":\"<name>\"}",reminder:"REMINDER",fold:"first"});
console.log("history entries:",t.history.length);
console.log("message:",JSON.stringify(t.message).slice(0,400));
console.log("history:",JSON.stringify(t.history).slice(0,600));
