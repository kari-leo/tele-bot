import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { Operation } from '../domain/resources.js'
import { wikiCreationTypes } from '../domain/wiki.js'

const documentBlocks = { type: 'array', description: 'Rich content instead of text. Use Mermaid source for diagrams.', items: {
  type: 'object', additionalProperties: false, properties: {
    type: { type: 'string', enum: ['text','callout','table','diagram'], required: true },
    text: { type: 'string', description: 'Paragraph, callout, or Mermaid source.' },
    rows: { type: 'array', description: 'Rectangular table rows.', items: { type: 'array', items: { type: 'string' } } },
  },
} } as const

export const documentParameters = {
  resource: { type: 'string', required: true, description: 'Document link or alias; a Wiki subtree alias also needs node_token for an existing child.' },
  action: { type: 'string', enum: ['inspect','query','append_content','create','update','delete'], required: true },
  params: { type: 'object', additionalProperties: false, properties: {
    node_token: { type: 'string', description: 'Original Wiki node token when a subtree alias is used.' },
    text: { type: 'string' },
    blocks: documentBlocks,
    title: { type: 'string' },
    range: { type: 'string' },
  } },
  params_json: { type: 'string', description: 'Legacy alternative to params.' },
} satisfies ParameterSchemaSpec

export const libraryParameters = {
  action: { type: 'string', enum: ['list','inspect','register','grant','revoke','remove'], required: true },
  reference: { type: 'string', description: 'Exact Feishu resource link from the user, registered alias, or name.' },
  scope: { type: 'string', enum: ['document','subtree'], description: 'For Wiki links, provide only when the user chose a single document or the entire subtree.' },
  table_id: { type: 'string', description: 'One table chosen by the user; optional if the link already specifies it.' },
  permissions: { type: 'array', items: { type: 'string' }, description: 'Explicit requested permissions from inspect, e.g. documents.update or bitable.delete. Omit to see choices.' },
} satisfies ParameterSchemaSpec

export const wikiActions = { list: 'query', create: 'create', update_title: 'update', move: 'move', append_content: 'append' } as const
export const wikiParameters = {
  resource: { type: 'string', required: true, description: 'Exact Wiki subtree alias from feishu_resources.' },
  action: { type: 'string', enum: Object.keys(wikiActions), required: true },
  params: { type: 'object', additionalProperties: false, properties: {
    parent_node_token: { type: 'string', description: 'Parent for list or create; omit to use the configured root.' },
    node_token: { type: 'string', description: 'Exact existing Wiki node to rename, move or append content to.' },
    target_parent_token: { type: 'string', description: 'Destination parent for a move, inside the same configured subtree.' },
    title: { type: 'string', description: 'Required title for create or update_title.' },
    obj_type: { type: 'string', enum: [...wikiCreationTypes], description: 'New node type. Defaults to docx.' },
    text: { type: 'string', description: 'Plain paragraphs. For create, combine title and text in one request; append_content adds to an existing docx.' },
    blocks: documentBlocks,
    page_size: { type: 'integer', description: 'List only; 1–50, default 20.' },
    page_token: { type: 'string', description: 'Continue a list using next_page_token with the same parent.' },
  } },
} satisfies ParameterSchemaSpec

export function bitableParameters(action:Operation['action']):ParameterSchemaSpec{
  const record={type:'object',additionalProperties:false,properties:{
    ...(action!=='create'?{record_id:{type:'string',required:true,description:'Exact record ID returned by query.'} as const}:{}),
    ...(action!=='delete'?{fields:{type:'object',additionalProperties:true,required:true,description:'Exact inspected field names mapped to Feishu field values.'} as const}:{}),
  }} as const
  let properties:ParameterSchemaSpec={}
  if(action==='query')properties={
    filter:{type:'object',additionalProperties:true,description:'Filter on exact field names; prefer this over scanning the whole table. Example: {conjunction:"and",conditions:[{field_name:"任务名称",operator:"contains",value:["面试"]}]}'},
    field_names:{type:'array',items:{type:'string'},description:'Return only the fields needed for this task.'},
    page_size:{type:'integer',description:'1..100 records; default 20. Use a filter for a specific record.'},
    page_token:{type:'string',description:'For continuation only; copy next_page_token and keep the same filter/field_names.'},
  }
  else if(action!=='inspect')properties={records:{type:'array',items:record,required:true,description:'1..500 records.'}}
  return {
    resource:{type:'string',required:true,description:'Exact alias from feishu_resources.'},
    ...(action!=='inspect'?{params:{type:'object',additionalProperties:false,properties}} as const:{}),
    params_json:{type:'string',description:'Legacy JSON encoding of params; do not combine with params. '+(action==='inspect'?'Use {}.':action==='query'?'Use filter/field_names/page_size/page_token.':'Use {records:[{'+(action==='create'?'fields:{...}':action==='delete'?'record_id:"..."':'record_id:"...",fields:{...}')+'}]}.')},
  }
}
