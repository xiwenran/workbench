import sys,json,types
from datetime import date,datetime
from pathlib import PurePosixPath
if sys.version_info < (3,10): raise RuntimeError("Python 3.10+ required")
data=json.load(sys.stdin)
for name in ["fm_compat","nx_compat","graph","signals","community","health","report"]:
    module=types.ModuleType(name)
    sys.modules[name]=module
    exec(compile(data["sources"][name+".py"], "verified-source/"+name+".py", "exec"),module.__dict__)
import graph,signals,community,health,report
class MemoryPath:
    def __init__(self,rel,modified):
        self.rel=PurePosixPath(rel)
        self.modified=datetime.fromisoformat(modified.replace("Z","+00:00")).timestamp()
    def stat(self): return types.SimpleNamespace(st_mtime=self.modified)
    def __str__(self): return str(self.rel)
pages={}
for item in data["documents"]:
    rel=item["path"]
    post=graph.load_post(item["content"])
    p=PurePosixPath(rel)
    pages[rel]=graph.Page(MemoryPath(rel,item["modifiedAt"]),rel,str(p.with_suffix("")),str(post.metadata.get("title") or p.stem),dict(post.metadata),post.content,item["content"],graph.extract_wikilinks(post.content))
graph.load_pages=lambda unused: pages
g,pages=graph.build_graph(None)
today=date.fromisoformat(data["today"])
c=community.analyze_communities(g,pages)
summary=dict(vault_path="本次授权范围子图",file_count=g.number_of_nodes(),link_count=g.number_of_edges(),community_count=c["community_count"],suggestions=signals.suggest_links(g,pages,top_n=20),zero_backlinks=c["zero_backlinks"],loose_communities=c["loose_communities"],health_issues=health.analyze_health(pages,today=today))
print(json.dumps(dict(summary=summary,markdown=report.render_report(summary,generated_on=today,output_path="仅内存预览，未保存")),ensure_ascii=False,allow_nan=False))
