from __future__ import annotations

from collections import defaultdict, deque
from math import log
from typing import Iterable


class _BaseGraph:
    def __init__(self) -> None:
        self._nodes: dict[str, dict] = {}

    def add_node(self, node: str, **attrs: dict) -> None:
        self._nodes.setdefault(node, {}).update(attrs)

    def nodes(self) -> list[str]:
        return list(self._nodes.keys())

    def number_of_nodes(self) -> int:
        return len(self._nodes)


class DiGraph(_BaseGraph):
    def __init__(self) -> None:
        super().__init__()
        self._succ: dict[str, dict[str, dict]] = defaultdict(dict)
        self._pred: dict[str, dict[str, dict]] = defaultdict(dict)

    def add_edge(self, left: str, right: str, **attrs: dict) -> None:
        self.add_node(left)
        self.add_node(right)
        self._succ[left][right] = attrs
        self._pred[right][left] = attrs

    def has_edge(self, left: str, right: str) -> bool:
        return right in self._succ.get(left, {})

    def number_of_edges(self) -> int:
        return sum(len(targets) for targets in self._succ.values())

    def predecessors(self, node: str) -> list[str]:
        return list(self._pred.get(node, {}).keys())

    def in_degree(self, node: str) -> int:
        return len(self._pred.get(node, {}))

    def out_degree(self, node: str) -> int:
        return len(self._succ.get(node, {}))

    def to_undirected(self) -> "Graph":
        graph = Graph()
        for node, attrs in self._nodes.items():
            graph.add_node(node, **attrs)
        for left, targets in self._succ.items():
            for right, attrs in targets.items():
                graph.add_edge(left, right, **attrs)
        return graph


class Graph(_BaseGraph):
    def __init__(self) -> None:
        super().__init__()
        self._adj: dict[str, dict[str, dict]] = defaultdict(dict)

    def add_edge(self, left: str, right: str, **attrs: dict) -> None:
        self.add_node(left)
        self.add_node(right)
        self._adj[left][right] = attrs
        self._adj[right][left] = attrs

    def number_of_edges(self) -> int:
        return sum(len(neighbors) for neighbors in self._adj.values()) // 2

    def neighbors(self, node: str) -> set[str]:
        return set(self._adj.get(node, {}).keys())

    def subgraph(self, members: Iterable[str]) -> "Graph":
        member_set = set(members)
        graph = Graph()
        for node in member_set:
            if node in self._nodes:
                graph.add_node(node, **self._nodes[node])
        for left in member_set:
            for right, attrs in self._adj.get(left, {}).items():
                if right in member_set and left <= right:
                    graph.add_edge(left, right, **attrs)
        return graph


def adamic_adar_index(graph: Graph, pairs: Iterable[tuple[str, str]]):
    for left, right in pairs:
        common = graph.neighbors(left) & graph.neighbors(right)
        score = 0.0
        for node in common:
            degree = len(graph.neighbors(node))
            if degree > 1:
                score += 1 / log(degree)
        yield left, right, score


def best_partition(graph: Graph) -> dict[str, int]:
    partition: dict[str, int] = {}
    seen: set[str] = set()
    group = 0
    for start in graph.nodes():
        if start in seen:
            continue
        queue = deque([start])
        seen.add(start)
        while queue:
            node = queue.popleft()
            partition[node] = group
            for neighbor in graph.neighbors(node):
                if neighbor not in seen:
                    seen.add(neighbor)
                    queue.append(neighbor)
        group += 1
    return partition


class _NXCompat:
    DiGraph = DiGraph
    Graph = Graph
    adamic_adar_index = staticmethod(adamic_adar_index)
    best_partition = staticmethod(best_partition)


nx = _NXCompat()
