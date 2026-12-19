(function(){
"use strict";
const SETTINGS_ID="app-preferences";
let overrides={};
const normalize=value=>String(value||"").trim();
function replaceText(root){
if(!root)return;
const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
for(const node of nodes){
const original=normalize(node.nodeValue);
if(original&&Object.prototype.hasOwnProperty.call(overrides,original))node.nodeValue=node.nodeValue.replace(original,overrides[original]);
}
const elements=root.querySelectorAll?root.querySelectorAll("[placeholder],[title],[aria-label]"):[];
for(const el of elements){
for(const attr of ["placeholder","title","aria-label"]){
const value=normalize(el.getAttribute(attr));
if(value&&Object.prototype.hasOwnProperty.call(overrides,value))el.setAttribute(attr,overrides[value]);
}
}
const title=normalize(document.title);
if(title&&Object.prototype.hasOwnProperty.call(overrides,title))document.title=overrides[title];
}
async function start(){
try{
if(!window.GarmentDB)return;
const prefs=await GarmentDB.get("settings",SETTINGS_ID);
overrides=(prefs&&prefs.labelOverrides)||{};
replaceText(document.body);
const observer=new MutationObserver(records=>{for(const record of records){for(const node of record.addedNodes){if(node.nodeType===Node.ELEMENT_NODE)replaceText(node);else if(node.nodeType===Node.TEXT_NODE){const value=normalize(node.nodeValue);if(value&&Object.prototype.hasOwnProperty.call(overrides,value))node.nodeValue=node.nodeValue.replace(value,overrides[value]);}}}});
observer.observe(document.body,{childList:true,subtree:true});
}catch(error){console.warn("Custom app wording could not be loaded:",error);}
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});else start();
window.GarmentLabels={getOverrides:()=>({...overrides})};
})();