import {editions, angle} from './editions.mjs';

const pages = [['chai','Cyber Chai with Vikas'],['take','Vikas’s Security Take'],['ciso','CISO Corner']];
const date = ts => new Date(ts).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}) + ' IST';
function Story({item, brief}) {
  const url = /^https?:\/\//i.test(item.source_url) ? item.source_url : null;
  return <div className="ed-story">
    <small>{item.source} · {date(item.ts)}</small>
    {url ? <a href={url} target="_blank" rel="noopener noreferrer">{item.title} ↗</a> : <strong>{item.title}</strong>}
    {brief && <p>{item.action?.do_now || (item.summary?.length > 45 && !item.summary.startsWith(item.title) ? item.summary.slice(0,180).trim() + (item.summary.length>180?'…':'') : angle(item)[1])}</p>}
  </div>;
}
export default function Editions({feed, now}) {
  const read = () => pages.find(([id]) => location.hash === '#'+id)?.[0];
  const [page,set] = React.useState(()=>read() || 'chai');
  React.useEffect(()=>{
    function follow() {
      const id = read();
      if (id) {
        set(id);
        document.getElementById('editions')?.scrollIntoView({block:'start'});
      }
    }
    follow();
    window.addEventListener('hashchange',follow);
    return ()=>window.removeEventListener('hashchange',follow);
  },[]);
  const {chai,lead,week,urgent,exploited} = React.useMemo(()=>editions(feed,now),[feed,now]);
  const [question,advice] = lead ? angle(lead) : [];
  const focus = urgent[0] || exploited[0] || week[0];
  return <section id="editions" aria-label="BCyberAware daily editions">
    <header><b>BCYBERAWARE / DAILY</b><span>Automated brief · {date(feed.fetched_at)}</span></header>
    <div className="ed-nav">{pages.map(([id,name])=><a key={id} href={'#'+id}
      aria-current={page===id?'page':undefined} onClick={()=>set(id)}>{name}</a>)}</div>
    <div className="ed-body" aria-live="polite" key={page}>
    {page==='chai' && <>
      <small>Morning read · Top stories from the last 24 hours</small>
      {chai.length>0 && <Story brief item={chai[0]}/>}
      {chai.length>1 && <details><summary>Read {chai.length-1} more</summary>
        {chai.slice(1).map(a=><Story brief key={a.title} item={a}/>)}</details>}
    </>}
    {page==='take' && lead && <>
      <small>Automated analysis · Based on today’s highest-ranked story</small>
      <h3>{question}</h3><p>{advice}</p>
      {lead.action?.do_now && <p><b>Action for the team</b> · {lead.action.do_now}</p>}
      <Story item={lead}/>
    </>}
    {page==='ciso' && focus && <>
      <small>Last 7 days · Based on the current feed</small>
      <h3>{urgent.length} marked Act Now · {exploited.length} flagged as exploited</h3>
      <p><b>Business risk</b> · {urgent.length ? 'Check whether the priority findings affect revenue, customer data or service availability.' : 'Confirm whether the leading report affects a critical service or supplier.'}</p>
      <p><b>Board question</b> · Which services remain exposed, who owns the risk and when will we verify remediation?</p>
      <p><b>Next step</b> · {angle(focus)[1]}</p>
      <Story item={focus}/>
    </>}
    {!(page==='ciso'?focus:lead) && <p>No recent items in this view. Check the live feed below.</p>}
    </div>
  </section>;
}
