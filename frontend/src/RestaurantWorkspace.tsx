import AgentWorkspace from './AgentWorkspace';
import type { AgentWorkspaceProps } from './AgentWorkspace';

export default function RestaurantWorkspace(props: AgentWorkspaceProps) {
  return <AgentWorkspace key={props.id} {...props} />;
}
