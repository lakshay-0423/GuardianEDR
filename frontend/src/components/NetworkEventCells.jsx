import EventDetails from './EventDetails';
import { display, observationLabels } from './eventPresentation';

const socket = (address, port) => {
  if (address == null || address === '') return 'Unavailable';
  if (port == null) return `${address} (port unavailable)`;
  return `${address.includes(':') ? `[${address}]` : address}:${port}`;
};

const NetworkEventCells = ({ event }) => {
  const network = event.payload ?? {};
  const local = socket(network.localAddress, network.localPort);
  const remote = socket(network.remoteAddress, network.remotePort);
  const observation = observationLabels[network.observationKind] ?? 'Network observation';
  return <>
    <td><strong>{observation}</strong><span>{display(network.protocol)}</span></td>
    <td className="network-address">{local}</td>
    <td className="network-address">{remote}</td>
    <td>{display(network.state)}</td>
    <td><strong>{display(network.processName)}</strong><span>PID {display(network.processId)}</span></td>
    <td><EventDetails event={event} fields={[
      ['Observation', observation],
      ['Transport', network.protocol],
      ['Address family', network.addressFamily],
      ['Local endpoint', local],
      ['Remote endpoint', remote],
      ['TCP state', network.state],
      ['Direction', 'Unknown'],
      ['Process name (best effort)', network.processName],
      ['Process ID', network.processId],
    ]} /></td>
  </>;
};

export default NetworkEventCells;
