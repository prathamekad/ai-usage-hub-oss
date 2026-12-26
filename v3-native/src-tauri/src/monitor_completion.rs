//! Fixture-only completion validation. Independently derive the latest eight rows
//! from the exact UTF-8 records sent to the child; never trust a worker count.
use super::{Check,FAILED};
use serde_json::{json,Value};
use std::time::{SystemTime,UNIX_EPOCH};

#[link(name="kernel32")]
unsafe extern "system" {fn FileTimeToSystemTime(ft:*const [u32;2], utc:*mut [u16;8])->i32;}
fn iso(ms:u64)->Result<String,&'static str>{
    let ticks=ms.checked_add(11644473600000).and_then(|t|t.checked_mul(10000)).ok_or(FAILED)?;
    let mut utc=[0u16;8]; let ft=[ticks as u32,(ticks>>32) as u32];
    if unsafe{FileTimeToSystemTime(&ft,&mut utc)}==0 || utc[0]>9999 {return Err(FAILED)}
    let [y,m,_,d,h,min,s,f]=utc;
    Ok(format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}.{f:03}Z"))
}
pub(super) fn wall_iso()->Result<String,&'static str>{
    iso(SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_|FAILED)?.as_millis().try_into().map_err(|_|FAILED)?)
}
pub(super) fn validate(records:&[String], report:&Value, earliest:&str, check:Check<'_>)->Result<(),&'static str>{
    let at=report["checkedAt"].as_str().ok_or(FAILED)?;
    if at.len()!=24 || at<earliest || at>wall_iso()?.as_str() {return Err(FAILED)}
    let template=b"0000-00-00T00:00:00.000Z";
    if !at.bytes().zip(template).all(|(b,&t)|if t==b'0'{b.is_ascii_digit()}else{b==t}) {return Err(FAILED)}
    let mut candidates=Vec::with_capacity(records.len());
    for record in records {
        check("validate-record")?;
        let v:Value=serde_json::from_str(record).map_err(|_|FAILED)?;
        let ms=v["completed_at_ms"].as_u64().ok_or(FAILED)?;
        if ms==0 || v["version"]!=1 || !v["model"].is_string() {return Err(FAILED)}
        candidates.push((ms,v));
    }
    candidates.sort_by(|a,b| b.0.cmp(&a.0));
    let mut rows=Vec::with_capacity(8);
    for (ms,s) in candidates.into_iter().take(8) {
        // These quantitative fields are fully observed in the approved M0 seed.
        // Other input schemas must be reviewed separately; do not fill nulls.
        for k in ["text_delivery_tps","first_text_ms","request_ms","prompt_tokens","output_tokens","reasoning_tokens"] {
            if !s[k].is_number(){return Err(FAILED)}
        }
        rows.push(json!({"model":s["model"],"completedAt":iso(ms)?,"kind":"client_text_stream","tps":s["text_delivery_tps"],
            "ttftMs":s["first_text_ms"],"e2eMs":s["request_ms"],"contextPct":null,"reasoningMs":null,
            "promptTokens":s["prompt_tokens"],"outputTokens":s["output_tokens"],"reasoningTokens":s["reasoning_tokens"]}));
    }
    let expected=json!({"checkedAt":at,"sources":[
        {"id":"antigravity","label":"Antigravity","state":"unavailable","detail":"Completed generation telemetry · coverage may be partial","events":[]},
        {"id":"hermes","label":"Hermes","state":"unavailable","detail":"Turn completion only · not streaming speed","events":[],"usage":null,"stream":rows}]});
    if report != &expected {return Err(FAILED)} Ok(())
}
