import {useState} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import {AlertCircle, ArrowUp, ChevronDown, Clock3, RotateCcw, X} from 'lucide-react'
import {sizeLabel} from '../../shared/api'
import type {Job} from './queue'

export function QueuePanel({jobs, connected, action}: {
  jobs: Job[]; connected: boolean; action: (job: Job, kind: 'retry' | 'cancel') => void
}) {
  const [expanded, setExpanded] = useState(true)
  if (!jobs.length) return null
  const active = jobs.find(job => job.state === 'sending') ?? jobs[0]
  const bytes = jobs.reduce((total, job) => total + job.size, 0)
  const uploaded = jobs.reduce((total, job) => total + Math.min(job.size, job.offset), 0)
  return <motion.section className="transfer-queue" aria-label="File transfers"
    initial={{opacity: 0, y: 8}} animate={{opacity: 1, y: 0}} transition={{duration: 0.18}}>
    <button type="button" className="transfer-queue-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <ArrowUp size={15}/><strong>Transfers</strong><span>{jobs.length} {jobs.length === 1 ? 'file' : 'files'}</span>
      <ChevronDown size={16} className={expanded ? 'expanded' : ''}/>
    </button>
    {jobs.length > 1 && <div className="queue-overall"><progress max={Math.max(1, bytes)} value={uploaded} aria-label="Overall queue progress"/></div>}
    <AnimatePresence initial={false}>
      {expanded && <motion.ol initial={{opacity: 0}} animate={{opacity: 1}} exit={{opacity: 0}} transition={{duration: 0.14}}>
        {jobs.map(job => {
          const percent = job.size ? Math.min(100, Math.round(job.offset * 100 / job.size)) : 0
          const status = job.error || (job.state === 'sending' ? percent + '%' +
            (job.speed ? ' · ' + sizeLabel(job.speed) + '/s' : '') : connected ? 'Queued' : 'Waiting for connection')
          return <motion.li key={job.id} layout="position" initial={{opacity: 0, y: 6}} animate={{opacity: 1, y: 0}} transition={{duration: 0.15}}>
            {job.state === 'attention' ? <AlertCircle size={16}/> : <Clock3 size={16}/>}
            <div className="transfer-queue-name"><strong title={job.name}>{job.name}</strong><small>{status}</small>
              {job.state === 'sending' && <progress max={100} value={percent} aria-label={'Sending ' + job.name}/>}
            </div>
            {job.state !== 'sending' && <button type="button" className="icon-button" aria-label={'Retry ' + job.name} onClick={() => action(job, 'retry')}><RotateCcw size={15}/></button>}
            <button type="button" className="icon-button" aria-label={'Cancel ' + job.name} onClick={() => action(job, 'cancel')}><X size={16}/></button>
          </motion.li>
        })}
      </motion.ol>}
    </AnimatePresence>
    {!expanded && <span className="transfer-queue-summary">{active.name}</span>}
  </motion.section>
}
