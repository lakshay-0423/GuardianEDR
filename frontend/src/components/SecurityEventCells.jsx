import EventDetails from './EventDetails';
import { display, utc } from './eventPresentation';

const SecurityEventCells = ({ event }) => {
  const audit = event.payload ?? {};

  return <>
    <td><strong>{display(audit.eventId)}</strong><span>Version {display(audit.eventVersion)}</span></td>
    <td className="event-log-table__path"><strong>{display(audit.processName)}</strong><span>PID {display(audit.processId)}</span></td>
    <td className="event-log-table__path"><strong>{display(audit.parentProcessName)}</strong><span>PID {display(audit.parentProcessId)}</span></td>
    <td><EventDetails event={event} fields={[
      ['Observed by agent (UTC)', utc(audit.observedAt)],
      ['Windows channel', audit.channel],
      ['Windows provider', audit.provider],
      ['Windows event ID', audit.eventId],
      ['Windows event version', audit.eventVersion],
      ['Windows record ID', audit.recordId],
      ['Executable basename', audit.processName],
      ['Process ID', audit.processId],
      ['Creator executable basename', audit.parentProcessName],
      ['Creator process ID', audit.parentProcessId],
    ]} /></td>
  </>;
};

export default SecurityEventCells;
