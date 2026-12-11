"use client";

import { useEffect, useMemo, useState, type DragEvent } from "react";
import {
  Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useReactFlow,
  type Connection, type Edge, type Node, type NodeProps,
} from "@xyflow/react";
import {
  RiArrowRightLine, RiCheckDoubleLine, RiCodeBoxLine, RiCornerDownRightLine,
  RiInputMethodLine, RiSearchEyeLine, RiSparkling2Line, RiText,
} from "@remixicon/react";
import { useTheme } from "@/components/theme/ThemeProvider";
import { NODE_KINDS, NODE_LABELS, type NodeKind, type WorkflowGraph, type WorkflowNode, type WorkflowEdge } from "@/lib/v2/workflow";
import "./workflow-canvas.css";

export const nodeIcons = {
  input: RiInputMethodLine, research: RiSearchEyeLine, condition: RiCornerDownRightLine,
  "system-prompt": RiCodeBoxLine, "user-prompt": RiText, model: RiSparkling2Line,
  output: RiArrowRightLine, approval: RiCheckDoubleLine,
};

const MIME = "application/agentsdr-workflow-node";
type CanvasNode = Node<WorkflowNode, "workflow">;

function GraphNode({ data, selected }: NodeProps<CanvasNode>) {
  const Icon = nodeIcons[data.kind];
  return (
    <div className={`sdr-flow-node ${selected ? "is-selected" : ""}`} data-kind={data.kind}>
      <Handle type="target" id="left" position={Position.Left} style={{ top: "34%" }} />
      <Handle type="target" id="top" position={Position.Top} />
      <Handle type="target" id="right-input" position={Position.Right} style={{ top: "32%" }} />
      <span className="sdr-flow-glyph"><Icon size={17} aria-hidden /></span>
      <div className="min-w-0">
        <p className="truncate font-semibold">{data.name || "Untitled node"}</p>
        <p className="mt-0.5 truncate text-paragraph-xs text-text-sub-600">{NODE_LABELS[data.kind]}</p>
      </div>
      <Handle type="source" id="right" position={Position.Right} style={{ top: "64%" }} />
      <Handle type="source" id="left-output" position={Position.Left} style={{ top: "66%" }} />
      <Handle type="source" id="bottom" position={Position.Bottom} />
    </div>
  );
}

const nodeTypes = { workflow: GraphNode };

function graphConnection({ source, target, sourceHandle, targetHandle }: Connection): Omit<WorkflowEdge, "id"> {
  return {
    source, target,
    sourceHandle: (sourceHandle ?? undefined) as WorkflowEdge["sourceHandle"],
    targetHandle: (targetHandle ?? undefined) as WorkflowEdge["targetHandle"],
  };
}

export function NodePalette({ add, disabled }: { add: (kind: NodeKind) => void; disabled: boolean }) {
  function start(event: DragEvent, kind: NodeKind) {
    event.dataTransfer.setData(MIME, kind);
    event.dataTransfer.effectAllowed = "copy";
  }
  return (
    <aside className="border-b border-stroke-soft-200 bg-bg-white-0 p-3 @min-[650px]:border-b-0 @min-[650px]:border-r">
      <h3 className="mb-2 text-label-sm text-text-strong-950">Add nodes</h3>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 @min-[650px]:grid-cols-1">
        {NODE_KINDS.map((kind) => {
          const Icon = nodeIcons[kind];
          return (
            <button key={kind} type="button" draggable={!disabled} disabled={disabled}
              onDragStart={(event) => start(event, kind)} onClick={() => add(kind)}
              className="sdr-flow-palette flex min-w-0 items-center gap-1.5 rounded-lg border border-stroke-soft-200 p-1.5 text-left text-paragraph-xs hover:bg-bg-weak-50 focus-visible:outline-2 focus-visible:outline-primary-base disabled:opacity-45"
              data-kind={kind}>
              <span className="sdr-flow-glyph"><Icon size={14} aria-hidden /></span>
              <span>{NODE_LABELS[kind]}</span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}

export function WorkflowCanvas({
  graph, selection, disabled, expanded, onSelect, onConnect, onReconnect, onMove, onAdd,
}: {
  graph: WorkflowGraph;
  selection: { node?: string; edge?: string };
  disabled: boolean;
  expanded: boolean;
  onSelect: (selection: { node?: string; edge?: string }) => void;
  onConnect: (connection: Omit<WorkflowEdge, "id">) => void;
  onReconnect: (id: string, connection: Omit<WorkflowEdge, "id">) => void;
  onMove: (id: string, position: WorkflowNode["position"]) => void;
  onAdd: (kind: NodeKind, position: WorkflowNode["position"]) => void;
}) {
  const { fitView, screenToFlowPosition } = useReactFlow();
  const { resolved } = useTheme();
  useEffect(() => {
    const frame = requestAnimationFrame(() => void fitView({ padding: 0.14, maxZoom: 1.15 }));
    return () => cancelAnimationFrame(frame);
  }, [expanded, fitView]);
  const [moved, setMoved] = useState<Record<string, WorkflowNode["position"]>>({});
  const [nodes, edges] = useMemo(() => {
    const nodes: CanvasNode[] = graph.nodes.map((node) => ({
      id: node.id, type: "workflow", position: moved[node.id] ?? node.position, data: node,
      selected: node.id === selection.node, ariaLabel: node.name, initialWidth: 153, initialHeight: 61,
    }));
    const positions = new Map(graph.nodes.map((node) => [node.id, node.position]));
    const edges: Edge[] = graph.edges.map((edge) => {
      const source = positions.get(edge.source);
      const target = positions.get(edge.target);
      const down = source && target && Math.abs(source.x - target.x) < 90 && target.y > source.y;
      const backwards = source && target && target.x < source.x;
      return { ...edge, type: "smoothstep", sourceHandle: edge.sourceHandle ?? (down ? "bottom" : backwards ? "left-output" : "right"),
        targetHandle: edge.targetHandle ?? (down ? "top" : backwards ? "right-input" : "left"), selected: edge.id === selection.edge,
        markerEnd: { type: MarkerType.ArrowClosed, color: "#7c8db5", width: 13, height: 13 } };
    });
    return [nodes, edges];
  }, [graph, moved, selection]);

  return (
    <div className={`sdr-flow-canvas min-w-0 ${expanded ? "h-[420px] @min-[650px]:h-full @min-[650px]:min-h-[360px]" : "h-[430px]"}`} role="region" aria-label="Workflow canvas"
      onDragOver={(event) => { if (!disabled && event.dataTransfer.types.includes(MIME)) event.preventDefault(); }}
      onDrop={(event) => {
        const kind = event.dataTransfer.getData(MIME) as NodeKind;
        if (disabled || !NODE_KINDS.includes(kind)) return;
        event.preventDefault();
        onAdd(kind, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
      }}>
      <ReactFlow fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.05 }} minZoom={0.25} maxZoom={2}
        colorMode={resolved} nodes={nodes} edges={edges} nodeTypes={nodeTypes}
        nodesDraggable={!disabled} nodesConnectable={!disabled} edgesReconnectable={!disabled}
        deleteKeyCode={null} multiSelectionKeyCode={null} selectionKeyCode={null}
        onNodeClick={(_, node) => onSelect({ node: node.id })}
        onEdgeClick={(_, edge) => onSelect({ edge: edge.id })}
        onPaneClick={() => onSelect({})}
        onNodesChange={(changes) => {
          for (const change of changes) {
            if (change.type === "select" && change.selected) onSelect({ node: change.id });
            if (change.type !== "position" || !change.position) continue;
            if (change.dragging) {
              const position = change.position;
              setMoved((positions) => ({ ...positions, [change.id]: position }));
            } else {
              setMoved((positions) => {
                const next = { ...positions };
                delete next[change.id];
                return next;
              });
              onMove(change.id, change.position);
            }
          }
        }}
        onEdgesChange={(changes) => {
          const selected = changes.find((change) => change.type === "select" && change.selected);
          if (selected?.type === "select") onSelect({ edge: selected.id });
        }}
        onConnect={(connection) => onConnect(graphConnection(connection))}
        onReconnect={(edge, connection) => onReconnect(edge.id, graphConnection(connection))}
        isValidConnection={({ source, target }) => source !== target && !graph.edges.some((edge) => edge.source === source && edge.target === target)}
        proOptions={{ hideAttribution: true }}>
        <Background color="var(--color-stroke-soft-200)" gap={19} size={1.25} />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable ariaLabel="Workflow minimap" className="sdr-minimap"
          nodeColor="#8294ba" nodeStrokeColor="#8294ba" style={{ width: 125, height: 82 }} />
      </ReactFlow>
    </div>
  );
}
