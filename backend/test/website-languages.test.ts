import {test} from 'node:test';
import assert from 'node:assert/strict';
import {translationHash,translationSource,languageView,validateTranslation,requireWebsiteTranslations} from '../src/website-languages.js';
import {renderWebsite,type WebsiteSnapshot} from '../src/website-html.js';
import {websiteContentHash} from '../src/website-source.js';
import {readWebsiteSkill} from '../src/website-skills.js';
const base:WebsiteSnapshot={restaurant:{id:'rst_fixture',name:'Casa',description:'Original description',cuisine_type:null,address_line1:null,address_line2:null,city:null,region:null,postal_code:null,country_code:null,contact_email:null,contact_phone:null,timezone:'America/New_York',currency:'USD',primary_locale:'en',reservation_enabled:true},opening_hours:[{weekday:1,opens_at_local:'09:00',closes_at_local:'18:00',closes_day_offset:0}],assets:[],menu:{revision:1,data:{categories:[{name:'Menu',items:[{name:'Soup',description:'Vegetables',price_text:'$12',review_note:null}]}],warnings:[]}}};
const raw={html_body:'<main id="menu"><h1><restaurant-name></restaurant-name></h1><h2><restaurant-copy en="Visit us" zh="到店信息" es="Visítanos"></restaurant-copy></h2><restaurant-description></restaurant-description><restaurant-menu></restaurant-menu></main>',css:'main{padding:1rem}',summary:'Preview'};
test('三语共用价格时段，翻译独立，语言切换不依赖脚本且锚点隔离',()=>{
 const snapshot=structuredClone(base),source=translationSource(base.restaurant,base.menu!.data),hash=translationHash(source);
 const es={...structuredClone(source),description:'Descripción',categories:[{name:'Menú',items:[{name:'Sopa',description:'Verduras'}]}]};
 const zh={...structuredClone(source),description:'介绍',categories:[{name:'菜单',items:[{name:'汤',description:'蔬菜'}]}]};
 snapshot.restaurant.website_languages={source_locale:'en',locales:['en','es','zh-CN'],translations:{es:{source_hash:hash,confirmed:true,content:es},'zh-CN':{source_hash:hash,confirmed:true,content:zh}}};
 const html=renderWebsite(raw,snapshot).html;
 for(const fragment of ['Sopa','汤','Soup','Reserva una mesa','在线订位','Visítanos','id="es-menu"','href="#site-lang-es"'])assert.ok(html.includes(fragment),fragment);
 assert.equal(html.split('$12').length-1,3);assert.doesNotMatch(html,/<script/);
 assert.notEqual(websiteContentHash(snapshot),websiteContentHash(base));
 snapshot.restaurant.description='Changed';assert.equal(languageView(snapshot.restaurant,translationSource(snapshot.restaurant,snapshot.menu!.data)).status.es,'stale');
 assert.throws(()=>requireWebsiteTranslations(snapshot.restaurant,translationSource(snapshot.restaurant,snapshot.menu!.data)),{code:'WEBSITE_TRANSLATION_REQUIRED'});
});
test('翻译拒绝价格字段、数量漂移和未知属性',()=>{
 const source=translationSource(base.restaurant,base.menu!.data);
 assert.deepEqual(validateTranslation(source,source),source);
 assert.throws(()=>validateTranslation({...source,price:'1'},source),{code:'TRANSLATION_INVALID'});
 assert.throws(()=>validateTranslation({...source,categories:[]},source),{code:'TRANSLATION_MENU_MISMATCH'});
 assert.equal(readWebsiteSkill('../../.env'),null);
 const skill=readWebsiteSkill('graphic')!;skill.instructions='mutated';assert.notEqual(readWebsiteSkill('graphic')!.instructions,'mutated');
});

test('photo-cover 技能示例按三种语言生成真实封面和各自的菜单锚点', () => {
  const skill = readWebsiteSkill('photo-cover')!;
  const snippet = (language:string) => skill.instructions.split('```'+language+'\n')[1]!.split('```')[0]!;
  const id = 'ast_'+'f'.repeat(24);
  const snapshot = structuredClone(base);
  snapshot.assets = [{id,kind:'restaurant_photo',mime_type:'image/jpeg',checksum:'0'.repeat(64),width_px:864,height_px:1152}];
  const source = translationSource(base.restaurant,base.menu!.data);
  const translation = {source_hash:translationHash(source),confirmed:true,content:source};
  snapshot.restaurant.website_languages = {source_locale:'en',locales:['en','es','zh-CN'],translations:{es:translation,'zh-CN':translation}};
  const {html} = renderWebsite({...raw, html_body:snippet('html').replace('SELECTED_ID',id)+raw.html_body, css:snippet('css')}, snapshot);
  for (const [locale,label] of [['es','Ver menú'],['en','View menu'],['zh-CN','查看菜单']]) {
    assert.ok(html.includes('href="#'+locale+'-menu"') && html.includes('id="'+locale+'-menu"'));
    assert.ok(html.includes('>'+label+'</span>'));
  }
  assert.equal(html.split(' data-site-cover>').length-1,3);
  assert.equal(html.split('fetchpriority="high"').length-1,3);
  assert.match(html,/prefers-reduced-motion:no-preference/);
  assert.match(html,/tf-cover-enter/);
});
