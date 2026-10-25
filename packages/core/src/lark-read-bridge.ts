/** 固定桥随业务代码打包；长脚本只在本机发布一次，不进入每轮模型输入。 */
export const LARK_READ_BRIDGE = String.raw`import hashlib,json,pathlib,subprocess,sys,time,urllib.parse,datetime,re

def digest(value):
    return hashlib.sha256(value).hexdigest()

def main():
    if len(sys.argv)!=4:
        raise RuntimeError("固定读取参数无效")
    context_path=pathlib.Path(sys.argv[1])
    if not context_path.is_absolute() or context_path.resolve()!=context_path or context_path.stat().st_nlink!=1:
        raise RuntimeError("读取上下文身份变化")
    if digest(pathlib.Path(__file__).read_bytes())!=sys.argv[3]:
        raise RuntimeError("固定读取桥版本变化")
    raw=context_path.read_bytes()
    if len(raw)>65536 or digest(raw)!=sys.argv[2]:
        raise RuntimeError("读取上下文发生变化")
    context=json.loads(raw)
    required={"version","cwd","projectIdentity","accountId","executable","targets","composerSha256","nonce","expiresAt"}
    if set(context)!=required or context["version"]!=1 or time.time()*1000>=context["expiresAt"] or not re.fullmatch(r"[a-f0-9]{64}",context["composerSha256"]):
        raise RuntimeError("读取上下文已失效")
    cwd=pathlib.Path(context["cwd"])
    if not cwd.is_absolute() or cwd.resolve()!=cwd or [cwd.stat().st_dev,cwd.stat().st_ino]!=context["projectIdentity"]:
        raise RuntimeError("项目身份变化")
    executable=context["executable"]
    if not isinstance(executable,str) or not pathlib.Path(executable).is_absolute() or not 1<=len(context["targets"])<=12:
        raise RuntimeError("固定读取范围无效")
    def command(args):
        result=subprocess.run([executable]+args,cwd=str(cwd),capture_output=True,timeout=60,check=False)
        if result.returncode!=0 or len(result.stdout)>2*1024*1024:
            raise RuntimeError("飞书连接或文档权限检查失败")
        value=json.loads(result.stdout.decode("utf-8"))
        if not isinstance(value,dict) or value.get("error") or ("code" in value and value["code"]!=0):
            raise RuntimeError("飞书请求未成功")
        return value.get("data",value)
    def account():
        value=command(["contact","+get-user","--as","user","--format","json"])
        user=value.get("user",value)
        if user.get("open_id")!=context["accountId"]:
            raise RuntimeError("飞书账号与本轮读取范围不一致")
    account()
    sources=[]
    total=0
    for original in context["targets"]:
        url=urllib.parse.urlsplit(original)
        match=re.fullmatch(r"/(docx|wiki)/([A-Za-z0-9_-]{1,200})",url.path)
        if url.scheme!="https" or url.username or url.password or url.port or not re.fullmatch(r"(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)",url.hostname or "") or not match or url.query or url.fragment:
            raise RuntimeError("读取目标超出本轮范围")
        kind,token=match.groups()
        document_id=token
        title=None
        if kind=="wiki":
            node=command(["wiki","spaces","get_node","--params",json.dumps({"token":token}),"--as","user","--format","json"])["node"]
            if node.get("obj_type")!="docx" or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}",node.get("obj_token","")):
                raise RuntimeError("知识库节点不是新版云文档")
            document_id=node["obj_token"]
            title=node.get("title")
        offset=0
        body=""
        for page in range(100):
            value=command(["docs","+fetch","--doc",document_id,"--offset",str(offset),"--limit","100","--as","user","--format","json"])
            if not isinstance(value.get("markdown"),str) or not isinstance(value.get("has_more"),bool):
                raise RuntimeError("正文或分页字段缺失")
            body+=value["markdown"]
            if len(body.encode("utf-8"))+total>512*1024:
                raise RuntimeError("本轮正文超过读取上限")
            if isinstance(value.get("title"),str):
                title=value["title"]
            if not value["has_more"]:
                break
            next_offset=value.get("next_offset")
            if isinstance(next_offset,bool) or not isinstance(next_offset,int) or next_offset<=offset:
                raise RuntimeError("分页游标缺失或未前进")
            offset=next_offset
        else:
            raise RuntimeError("正文分页尚未完整取得")
        source={"kind":"feishu_document","originalUrl":original,"finalUrl":original,"documentId":document_id,"retrievedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"accountId":context["accountId"],"title":title,"body":body,"sha256":digest(body.encode("utf-8")),"trust":"external_reference","missingFields":([] if title else ["title"])+["owner","modifiedAt"]}
        if kind=="wiki":
            source["wikiNodeId"]=token
        if re.search(r"<(image|file|whiteboard|sheet|bitable)\b",body,re.I):
            source["missingFields"].append("embeddedMediaContent")
        total+=len(body.encode("utf-8"))
        sources.append(source)
    account()
    if time.time()*1000>=context["expiresAt"] or [cwd.stat().st_dev,cwd.stat().st_ino]!=context["projectIdentity"]:
        raise RuntimeError("读取期间项目或上下文已变化")
    print(json.dumps({"writes":False,"composerSha256":context["composerSha256"],"sources":sources},ensure_ascii=False))

try:
    main()
except Exception:
    print(json.dumps({"writes":False,"error":"飞书受控读取未完成，请核对固定桥、当前账号、目标权限或正文分页字段。"},ensure_ascii=False))
    sys.exit(1)
`;
