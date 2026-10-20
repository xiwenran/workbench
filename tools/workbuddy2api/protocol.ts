/** Protocol adaptation derived from Zhengyuuuui/workbuddy2api (MIT), pinned in source.json. */
import { randomUUID, createHash } from 'node:crypto';
type Value = Record<string, any>;
export class WorkBuddyProtocolError extends Error {}
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new WorkBuddyProtocolError('不支持的文字内容。');
  return value.map(p => { if (!['text','input_text','output_text'].includes(p?.type) || typeof p.text !== 'string') throw new WorkBuddyProtocolError('此请求包含尚不支持的内容。'); return p.text; }).join('');
}
function content(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new WorkBuddyProtocolError('消息内容无效。');
  return value.map(p => {
    if (['text','input_text','output_text'].includes(p?.type) && typeof p.text === 'string') return {type:'text',text:p.text};
    if (p?.type === 'input_image' && typeof p.image_url === 'string') return {type:'image_url',image_url:{url:p.image_url,...(p.detail?{detail:p.detail}:{})}};
    if (p?.type === 'image_url' && p.image_url?.url) return p;
    throw new WorkBuddyProtocolError('此请求包含尚不支持的附件。');
  });
}
function wireName(namespace:string|undefined,name:string){return namespace?'wb_'+createHash('sha256').update(namespace+'\0'+name).digest('hex').slice(0,40):name;}
export function responseTools(definitions:Value[]){
  const tools:Value[]=[],names=new Map<string,Value>();
  const add=(tool:Value,namespace?:string)=>{
    if(tool.type==='namespace'){if(namespace||typeof tool.name!=='string'||!Array.isArray(tool.tools))throw new WorkBuddyProtocolError('工具分组格式无效。');for(const child of tool.tools)add(child,tool.name);return;}
    if(!['function','custom'].includes(tool.type))throw new WorkBuddyProtocolError('此模型连接暂不支持该工具类型。');
    const name=tool.name??tool.function?.name;if(typeof name!=='string'||!name)throw new WorkBuddyProtocolError('工具名称无效。');
    const wire=wireName(namespace,name);if(names.has(wire))throw new WorkBuddyProtocolError('工具名称重复。');
    names.set(wire,{name,namespace,custom:tool.type==='custom'});tools.push({...tool,name:wire,...(tool.function?{function:{...tool.function,name:wire}}:{})});
  };
  for(const tool of definitions)add(tool);return {tools,names};
}
export function responsesToChat(body: Value): Value {
  if (body.previous_response_id) throw new WorkBuddyProtocolError('请发送完整会话上下文。');
  const messages: Value[] = [];
  if (body.instructions) messages.push({role:'system',content:text(body.instructions)});
  const input = typeof body.input === 'string' ? [{role:'user',content:body.input}] : body.input;
  if (!Array.isArray(input)) throw new WorkBuddyProtocolError('会话输入无效。');
  for (const item of input) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const custom=item.type === 'custom_tool_call';
      const call={id:item.call_id,type:'function',function:{name:wireName(item.namespace,item.name),arguments:custom?JSON.stringify({input:item.input}):item.arguments}};
      const previous=messages.at(-1);
      if(previous?.role==='assistant') (previous.tool_calls??=[]).push(call);
      else messages.push({role:'assistant',content:'',tool_calls:[call]});
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') messages.push({role:'tool',tool_call_id:item.call_id,content:text(item.output)});
    else if (['user','assistant','system','developer'].includes(item.role) && (!item.type || item.type==='message')) messages.push({role:item.role==='developer'?'system':item.role,content:content(item.content)});
    else throw new WorkBuddyProtocolError('此会话包含暂不支持的输入类型。');
  }
  const tools=responseTools(body.tools??[]).tools.map((tool:Value) => {
    if(tool.type==='function')return {type:'function',function:tool.function??{name:tool.name,description:tool.description??'',parameters:tool.parameters??{type:'object',properties:{}},...(tool.strict===undefined?{}:{strict:tool.strict})}};
    if(tool.type==='custom')return {type:'function',function:{name:tool.name,description:tool.description??'',parameters:{type:'object',properties:{input:{type:'string'}},required:['input'],additionalProperties:false}}};
    throw new WorkBuddyProtocolError('此模型连接暂不支持该工具类型。');
  });
  const result:Value={model:body.model,messages,stream:true,...(tools.length?{tools}:{})};
  for(const key of ['temperature','top_p','parallel_tool_calls','max_tokens'])if(body[key]!==undefined)result[key]=body[key];
  if(body.max_output_tokens!==undefined)result.max_tokens=body.max_output_tokens;
  if(body.reasoning?.effort && body.reasoning.effort!=='none') result.reasoning_effort=body.reasoning.effort;
  if(body.tool_choice)result.tool_choice=typeof body.tool_choice==='object'?{type:'function',function:{name:body.tool_choice.name}}:body.tool_choice;
  return result;
}
export function anthropicToChat(body:Value):Value {
  const messages:Value[]=[];
  if(body.system)messages.push({role:'system',content:text(body.system)});
  for(const message of body.messages??[]) {
    if(typeof message.content==='string'){messages.push(message);continue;}
    if(!Array.isArray(message.content))throw new WorkBuddyProtocolError('消息内容无效。');
    const normal:Value[]=[];const calls:Value[]=[];const results:Value[]=[];
    for(const part of message.content) {
      if(part.type==='tool_use')calls.push({id:part.id,type:'function',function:{name:part.name,arguments:JSON.stringify(part.input)}});
      else if(part.type==='tool_result')results.push({role:'tool',tool_call_id:part.tool_use_id,content:text(part.content)});
      else if(part.type==='text')normal.push({type:'text',text:part.text});
      else if(part.type==='image'&&part.source?.type==='base64')normal.push({type:'image_url',image_url:{url:`data:${part.source.media_type};base64,${part.source.data}`}});
      else throw new WorkBuddyProtocolError('此请求包含暂不支持的内容。');
    }
    messages.push(...results);
    if(normal.length||calls.length)messages.push({role:message.role,content:normal,...(calls.length?{tool_calls:calls}:{})});
  }
  return {model:body.model,messages,max_tokens:body.max_tokens,stream:true,...(body.temperature===undefined?{}:{temperature:body.temperature}),...(body.tools?.length?{tools:body.tools.map((t:Value)=>({type:'function',function:{name:t.name,description:t.description??'',parameters:t.input_schema}}))}:{}),...(body.tool_choice?{tool_choice:body.tool_choice.type==='tool'?{type:'function',function:{name:body.tool_choice.name}}:body.tool_choice.type==='any'?'required':body.tool_choice.type}: {})};
}
export async function* chatChunks(response:Response):AsyncGenerator<Value> {
  if(!response.body)throw new WorkBuddyProtocolError('模型未返回内容。');
  const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',finished=false;
  try {
    while(true){const {done,value}=await reader.read();buffer+=done?decoder.decode():decoder.decode(value,{stream:true});
      const lines=buffer.split(/\r?\n/);buffer=lines.pop()??'';if(done&&buffer){lines.push(buffer);buffer='';}
      if(buffer.length>4*1024*1024)throw new WorkBuddyProtocolError('模型响应片段过长。');
      for(const line of lines){if(!line.startsWith('data:'))continue;const raw=line.slice(5).trim();if(!raw)continue;if(raw==='[DONE]'){finished=true;return;}
        let chunk:Value;try{chunk=JSON.parse(raw);}catch{throw new WorkBuddyProtocolError('模型响应格式无效。');}
        if(chunk.error||chunk.code && chunk.code!==0)throw new WorkBuddyProtocolError('模型服务拒绝请求，请检查账号额度和模型权限。');
        yield chunk;if(chunk.choices?.some((c:Value)=>c.finish_reason))finished=true;
      }
      if(done)break;
    }
    if(!finished)throw new WorkBuddyProtocolError('模型连接提前结束，请重试。');
  } finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
}
export class ResponsesEncoder {
  readonly id=`resp_${randomUUID().replaceAll('-','')}`;readonly created_at=Math.floor(Date.now()/1000);
  #sequence=0;#output:Value[]=[];#text?:Value;#calls=new Map<number,Value>();#finish='';#usage:Value={};
  constructor(readonly model:string,readonly customNames=new Set<string>(),readonly definitions:Value[]=[]){}
  event(type:string,value:Value){return {type,sequence_number:this.#sequence++,...value};}
  response(status='in_progress'){return {id:this.id,object:'response',created_at:this.created_at,model:this.model,status,output:this.#output,parallel_tool_calls:true,usage:{input_tokens:this.#usage.prompt_tokens??0,output_tokens:this.#usage.completion_tokens??0,total_tokens:this.#usage.total_tokens??0,input_tokens_details:{cached_tokens:this.#usage.prompt_tokens_details?.cached_tokens??0},output_tokens_details:{reasoning_tokens:this.#usage.completion_tokens_details?.reasoning_tokens??0}}};}
  start(){return [this.event('response.created',{response:this.response()}),this.event('response.in_progress',{response:this.response()})];}
  feed(chunk:Value){const events:Value[]=[];if(chunk.usage)this.#usage=chunk.usage;
    for(const choice of chunk.choices??[]){if(choice.index && choice.index!==0)continue;this.#finish=choice.finish_reason??this.#finish;const delta=choice.delta??{};
      if(delta.content){if(!this.#text){this.#text={id:`msg_${randomUUID()}`,type:'message',role:'assistant',status:'in_progress',content:[{type:'output_text',text:'',annotations:[]}]};this.#output.push(this.#text);const i=this.#output.indexOf(this.#text);events.push(this.event('response.output_item.added',{output_index:i,item:structuredClone({...this.#text,content:[]})}),this.event('response.content_part.added',{item_id:this.#text.id,output_index:i,content_index:0,part:{type:'output_text',text:'',annotations:[]}}));}
        this.#text.content[0].text+=delta.content;events.push(this.event('response.output_text.delta',{item_id:this.#text.id,output_index:this.#output.indexOf(this.#text),content_index:0,delta:delta.content}));}
      for(const call of delta.tool_calls??[]){const index=call.index??0;let item=this.#calls.get(index);
        if(!item){item={id:`fc_${randomUUID()}`,type:'function_call',call_id:call.id??`call_${randomUUID()}`,name:'',arguments:'',status:'in_progress'};this.#calls.set(index,item);this.#output.push(item);}
        if(call.id)item.call_id=call.id;
        if(call.function?.name){item.name+=call.function.name;if(this.customNames.has(item.name))item.type='custom_tool_call';}
        if(call.function?.arguments)item.arguments+=call.function.arguments;
      }
    }return events;
  }
  finish(){if(!this.#finish)throw new WorkBuddyProtocolError('模型未确认回复结束。');if(this.#finish==='content_filter')throw new WorkBuddyProtocolError('回复被模型服务拦截。');
    const events:Value[]=[];
    for(const [index,item] of this.#output.entries()){
      if(item.type==='message'){item.status=this.#finish==='length'?'incomplete':'completed';const value={item_id:item.id,output_index:index,content_index:0};events.push(this.event('response.output_text.done',{...value,text:item.content[0].text}),this.event('response.content_part.done',{...value,part:item.content[0]}));}
      else {const spec=responseTools(this.definitions).names.get(item.name);if(spec){item.name=spec.name;if(spec.namespace)item.namespace=spec.namespace;if(spec.custom)item.type='custom_tool_call';}if(!item.name)throw new WorkBuddyProtocolError('模型返回了无名称的工具调用。');
        if(item.type==='custom_tool_call'){let parsed:Value;try{parsed=JSON.parse(item.arguments);}catch{throw new WorkBuddyProtocolError('工具调用参数无效。');}if(typeof parsed.input!=='string')throw new WorkBuddyProtocolError('工具调用参数无效。');item.input=parsed.input;delete item.arguments;}
        item.status='completed';events.push(this.event('response.output_item.added',{output_index:index,item:{...item,...(item.type==='function_call'?{arguments:''}:{input:''})}}));
        events.push(this.event(item.type==='function_call'?'response.function_call_arguments.done':'response.custom_tool_call_input.done',{item_id:item.id,output_index:index,...(item.type==='function_call'?{arguments:item.arguments}:{input:item.input})}));}
      events.push(this.event('response.output_item.done',{output_index:index,item:structuredClone(item)}));
    }
    if(!this.#output.length)throw new WorkBuddyProtocolError('模型返回了空回复。');
    const incomplete=this.#finish==='length';events.push(this.event(incomplete?'response.incomplete':'response.completed',{response:{...this.response(incomplete?'incomplete':'completed'),...(incomplete?{incomplete_details:{reason:'max_output_tokens'}}:{})}}));return events;
  }
}
export async function collectChat(chunks:AsyncIterable<Value>,model:string):Promise<Value>{
  const encoder=new ResponsesEncoder(model);for await(const chunk of chunks)encoder.feed(chunk);const final=encoder.finish().at(-1)!.response;
  const message:Value={role:'assistant',content:final.output.filter((i:Value)=>i.type==='message').map((i:Value)=>i.content[0].text).join('')||null};
  const calls=final.output.filter((i:Value)=>i.type==='function_call');if(calls.length)message.tool_calls=calls.map((i:Value)=>({id:i.call_id,type:'function',function:{name:i.name,arguments:i.arguments}}));
  return {id:final.id,object:'chat.completion',created:final.created_at,model,choices:[{index:0,message,finish_reason:final.status==='incomplete'?'length':calls.length?'tool_calls':'stop'}],usage:{prompt_tokens:final.usage.input_tokens,completion_tokens:final.usage.output_tokens,total_tokens:final.usage.total_tokens}};
}
export function chatToAnthropic(chat:Value):Value {
  const message=chat.choices[0].message;
  return {id:chat.id,type:'message',role:'assistant',model:chat.model,content:[...(message.content?[{type:'text',text:message.content}]:[]),...(message.tool_calls??[]).map((c:Value)=>({type:'tool_use',id:c.id,name:c.function.name,input:JSON.parse(c.function.arguments)}))],stop_reason:chat.choices[0].finish_reason==='length'?'max_tokens':message.tool_calls?.length?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:chat.usage.prompt_tokens,output_tokens:chat.usage.completion_tokens}};
}
