// Immutable fixture page layout. The store's generation is checked under its
// SQLite lock before every response. This is not a mutable/live producer.
use serde_json::{Value,json};
use std::collections::BTreeMap;
const CAP:usize=256*1024;
const TOTAL:usize=32*1024*1024;
const ERR:&str="Invalid fixture page request";
fn safe(s:&str)->bool{let b=s.as_bytes();!b.is_empty()&&b.len()<=64&&b[0].is_ascii_alphabetic()&&b.iter().all(|c|c.is_ascii_alphanumeric()||*c==b'_')&&s!="constructor"&&s!="prototype"}
fn text(v:&Value)->Result<String,String>{serde_json::to_string(v).map_err(|_|ERR.into())}
struct Section {kind:&'static str,count:usize,pages:Vec<Value>}
pub struct Pages{sections:BTreeMap<String,Section>,range:Value,generated_at:String}
impl Pages{
 pub fn new(source:&Value)->Result<Self,String>{
  let object=source.as_object().ok_or(ERR)?;
  let meta=source.get("metadata").and_then(Value::as_object).ok_or(ERR)?;
  let generated_at=meta.get("generatedAt").and_then(Value::as_str).ok_or(ERR)?.to_owned();
  let range=meta.get("range").ok_or(ERR)?.clone();
  if range["from"].as_str().is_none()||range["to"].as_str().is_none(){return Err(ERR.into())}
  let mut s=Self{sections:BTreeMap::new(),range,generated_at};
  let(mut total,mut pages)=(0usize,0usize);
  for(k,v)in object{
   if !safe(k){return Err(ERR.into())}
   if k!="metadata"{if let Some(m)=v.as_object(){if !m.is_empty(){
    for(name,value)in m{if !safe(name){return Err(ERR.into())}s.add(format!("{k}.{name}"),value,&mut total,&mut pages)?;}
    continue
   }}}
   s.add(k.clone(),v,&mut total,&mut pages)?;
  }
  Ok(s)
 }
 fn add(&mut self,name:String,v:&Value,total:&mut usize,pages:&mut usize)->Result<(),String>{
  if self.sections.len()>=128{return Err(ERR.into())}
  let mut out=Vec::new();
  let (kind,count)=if let Some(rows)=v.as_array(){
   let(mut batch,mut size)=(Vec::new(),2usize);
   for row in rows{
    let n=text(row)?.len();
    if n+2>CAP{return Err(ERR.into())}
    if !batch.is_empty()&&(batch.len()==200||size+n+1>CAP){out.push(Value::Array(std::mem::take(&mut batch)));size=2;}
    size+=n+usize::from(!batch.is_empty());batch.push(row.clone());
   }
   if !batch.is_empty()||out.is_empty(){out.push(Value::Array(batch));}
   ("array",rows.len())
  }else{out.push(v.clone());("value",1)};
  for p in &out{let n=text(p)?.len();*total+=n;*pages+=1;if n>CAP||*total>TOTAL||*pages>4096{return Err(ERR.into())}}
  self.sections.insert(name,Section{kind,count,pages:out});Ok(())
 }
 pub fn head(&self,generation:u64)->Value{
  let sections:Vec<_>=self.sections.iter().map(|(name,s)|json!({"name":name,"kind":s.kind,"count":s.count,"pageCount":s.pages.len()})).collect();
  json!({"generation":generation,"generatedAt":self.generated_at,"range":self.range,"sections":sections})
 }
 pub fn page(&self,generation:u64,name:&str,page:usize)->Result<Value,String>{
  let s=self.sections.get(name).ok_or(ERR)?;
  let v=s.pages.get(page).ok_or(ERR)?;
  Ok(json!({"generation":generation,"section":name,"page":page,"value":v}))
 }
 pub fn range_matches(&self,from:&str,to:&str)->bool{self.range["from"].as_str()==Some(from)&&self.range["to"].as_str()==Some(to)}
}
#[cfg(test)]mod tests{
 use super::*;
 fn dto(rows:Value)->Value{json!({"metadata":{"generatedAt":"2026-12-05T00:00:00.000Z","range":{"from":"2026-12-05","to":"2026-12-05"}},"localUsage":{"observations":rows},"billing":[]})}
 #[test]fn bounded_utf8_rows_and_order(){let rows:Vec<_>=(0..18000).map(|i|json!({"i":i,"text":"श".repeat(190)})).collect();let p=Pages::new(&dto(json!(rows))).unwrap();let h=p.head(1);let section=h["sections"].as_array().unwrap().iter().find(|s|s["name"]=="localUsage.observations").unwrap();let mut restored=vec![];for i in 0..section["pageCount"].as_u64().unwrap(){let page=p.page(1,"localUsage.observations",i as usize).unwrap();let v=page["value"].as_array().unwrap();assert!(v.len()<=200);assert!(text(&page["value"]).unwrap().len()<=CAP);restored.extend(v.clone());}assert_eq!(restored,rows);}
 #[test]fn invalid_keys_and_oversized_rows(){assert!(Pages::new(&dto(json!([{"big":"x".repeat(CAP)}]))).is_err());let mut x=dto(json!([]));x["constructor"]=json!(true);assert!(Pages::new(&x).is_err());}
 #[test]fn actual_fixture_wire_roundtrip(){
  let source:Value=serde_json::from_str(include_str!("../../../temp/batch13-fixture.json")).unwrap();
  let p=Pages::new(&source).unwrap();let h=p.head(1);
  let mut pages=vec![];
  for sec in h["sections"].as_array().unwrap(){
   let name=sec["name"].as_str().unwrap();
   for i in 0..sec["pageCount"].as_u64().unwrap(){pages.push(p.page(1,name,i as usize).unwrap());}
  }
  let output=std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp/batch13-native-wire.json");
  std::fs::write(output,serde_json::to_vec(&json!({"head":h,"pages":pages})).unwrap()).unwrap();
 }
 #[test]fn unknown_page_or_section_refused(){let p=Pages::new(&dto(json!([]))).unwrap();assert!(p.page(1,"billing",1).is_err());assert!(p.page(1,"../private",0).is_err());}
}