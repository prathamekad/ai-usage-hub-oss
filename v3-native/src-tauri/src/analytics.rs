use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Instant};

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all="camelCase")]
pub struct AnalyticsGroup {
    source_id: String,
    model: Option<String>,
    measurement_kind: String,
    events: usize,
    tps_samples: usize,
    weighted_tps: Option<f64>,
    tps_p50: Option<f64>,
    tps_p95: Option<f64>,
    context_samples: usize,
    context_pct: Option<f64>,
    context_p95: Option<f64>,
    ttft_samples: usize,
    ttft_p50: Option<f64>,
    ttft_p95: Option<f64>,
    e2e_samples: usize,
    e2e_p50: Option<f64>,
    e2e_p95: Option<f64>,
    reasoning_samples: usize,
    reasoning_p50: Option<f64>,
    compaction_samples: usize,
    compactions: Option<i64>,
}

#[derive(Default)]
struct Acc {
    events: usize, tokens: f64, duration: f64,
    tps: Vec<f64>, ctx: Vec<f64>, ttft: Vec<f64>, e2e: Vec<f64>, reasoning: Vec<f64>,
    compaction_samples: usize, compactions: i64,
}

fn positive(v: Option<f64>) -> Option<f64> { v.filter(|x| x.is_finite() && *x > 0.0) }
fn quant(a: &mut [f64], p: f64) -> Option<f64> {
    a.sort_by(f64::total_cmp);
    if a.is_empty() { None } else { Some(a[((a.len()-1) as f64*p).floor() as usize]) }
}
fn mean(a: &[f64]) -> Option<f64> { if a.is_empty() { None } else { Some(a.iter().sum::<f64>() / a.len() as f64) } }

fn group_rows(db: &Connection, from:&str, to:&str) -> rusqlite::Result<Vec<AnalyticsGroup>> {
    let mut stmt=db.prepare("SELECT source_id,model,measurement_kind,visible_output_tokens,generation_duration_ms,ttft_ms,e2e_latency_ms,reasoning_duration_ms,context_used_tokens,context_window_tokens,compacted_count FROM performance_events WHERE period_key BETWEEN ?1 AND ?2")?;
    let mut rows=stmt.query(params![from,to])?;
    let mut groups:BTreeMap<(String,Option<String>,String),Acc>=BTreeMap::new();
    while let Some(r)=rows.next()? {
        let source:String=r.get(0)?;
        let model:Option<String>=r.get(1)?;
        let kind:String=r.get(2)?;
        let stream=kind=="streaming_generation";
        let a=groups.entry((source,model,kind)).or_default();
        a.events+=1;
        let tokens=positive(r.get::<_,Option<f64>>(3)?);
        let duration=positive(r.get::<_,Option<f64>>(4)?).filter(|v|*v>=50.0);
        if stream {
            if let (Some(n),Some(d))=(tokens,duration) { a.tokens+=n;a.duration+=d;a.tps.push(n*1000.0/d); }
            if let Some(v)=positive(r.get(5)?) {a.ttft.push(v);}
        }
        if let Some(v)=positive(r.get(6)?) {a.e2e.push(v);}
        if let Some(v)=positive(r.get(7)?) {a.reasoning.push(v);}
        if let (Some(n),Some(d))=(r.get::<_,Option<f64>>(8)?,positive(r.get(9)?)) {
            if n.is_finite() && n>=0.0 && n<=d {a.ctx.push(100.0*n/d);}
        }
        if let Some(n)=r.get::<_,Option<i64>>(10)?.filter(|v|*v>=0) {a.compaction_samples+=1;a.compactions=a.compactions.saturating_add(n);}
    }
    Ok(groups.into_iter().map(|((source_id,model,measurement_kind),mut a)|AnalyticsGroup {
        source_id,model,measurement_kind,events:a.events,tps_samples:a.tps.len(),weighted_tps:if a.duration>0.0 {Some(a.tokens*1000.0/a.duration)}else{None},
        tps_p50:quant(&mut a.tps,0.5),tps_p95:quant(&mut a.tps,0.95),context_samples:a.ctx.len(),context_pct:mean(&a.ctx),context_p95:quant(&mut a.ctx,0.95),
        ttft_samples:a.ttft.len(),ttft_p50:quant(&mut a.ttft,0.5),ttft_p95:quant(&mut a.ttft,0.95),
        e2e_samples:a.e2e.len(),e2e_p50:quant(&mut a.e2e,0.5),e2e_p95:quant(&mut a.e2e,0.95),
        reasoning_samples:a.reasoning.len(),reasoning_p50:quant(&mut a.reasoning,0.5),
        compaction_samples:a.compaction_samples,compactions:if a.compaction_samples>0 {Some(a.compactions)}else{None},
    }).collect())
}

#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct Report { from:String,to:String,exported_at:String,groups:Vec<AnalyticsGroup>,query_ms:f64 }

fn read_report()->rusqlite::Result<Report>{
    let db=Connection::open_in_memory()?;
    db.execute_batch(crate::FIXTURE)?;
    db.execute_batch("ALTER TABLE performance_events ADD COLUMN ttft_ms REAL; ALTER TABLE performance_events ADD COLUMN e2e_latency_ms REAL; ALTER TABLE performance_events ADD COLUMN reasoning_duration_ms REAL;")?;
    db.pragma_update(None,"query_only",true)?;
    let (from,to,exported_at)=("2026-11-30","2026-12-01","2026-12-01T00:00:00Z");
    let t=Instant::now();let groups=group_rows(&db,from,to)?;
    Ok(Report {from:from.into(),to:to.into(),exported_at:exported_at.into(),groups,query_ms:t.elapsed().as_secs_f64()*1000.0})
}

// The in-memory synthetic SQL fixture has no account or source discovery.
#[tauri::command]
pub async fn analytics_summary()->Result<Report,String>{
    tauri::async_runtime::spawn_blocking(||read_report().map_err(|_|"Analytics snapshot unavailable or invalid".to_string())).await.map_err(|_|"Analytics worker unavailable".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn in_memory_fixture_preserves_populations() {
        let report=read_report().unwrap();
        assert_eq!(report.groups.iter().map(|g|g.events).sum::<usize>(),5);
        assert_eq!(report.groups.len(),3);
        let ag=&report.groups[0];
        assert_eq!(ag.tps_samples,2);
        assert!((ag.weighted_tps.unwrap() - 400.0/3.0).abs()<1e-10);
        assert_eq!(ag.context_pct,Some(60.0));
        assert_eq!(ag.ttft_samples,0);
    }
}
