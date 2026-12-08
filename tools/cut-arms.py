# Cut the two arms (upperarm..fingertips) out of Quaternius' Universal Base Characters
# Superhero_Male_FullBody.gltf (CC0) into a single small GLB with the full skeleton kept.
# Usage: python3 -I tools/cut-arms.py "<pack>/Base Characters/Godot - UE" base-arms.glb
# (base-arms.glb is the input of tools/build-arms-v3.py, which writes public/models/pilot-arms*.)
import json, sys, os, io, struct, numpy as np
from PIL import Image
d, out = sys.argv[1], sys.argv[2]
g = json.load(open(os.path.join(d,'Superhero_Male_FullBody.gltf')))
bin_ = open(os.path.join(d, g['buffers'][0]['uri']),'rb').read()
CT={5126:np.float32,5123:np.uint16,5125:np.uint32,5121:np.uint8}
NC={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4,'MAT4':16}
def acc(i):
    a=g['accessors'][i]; bv=g['bufferViews'][a['bufferView']]
    off=bv.get('byteOffset',0)+a.get('byteOffset',0); n=NC[a['type']]
    dt=np.dtype(CT[a['componentType']]); stride=bv.get('byteStride',dt.itemsize*n)
    raw=np.frombuffer(bin_,dtype=np.uint8,count=stride*(a['count']-1)+dt.itemsize*n,offset=off)
    out=np.lib.stride_tricks.as_strided(raw,shape=(a['count'],dt.itemsize*n),strides=(stride,1)).copy().view(dt).reshape(a['count'],n)
    if a.get('normalized'): out=out.astype(np.float32)/np.iinfo(dt).max
    return out
sk=g['skins'][0]; names=[g['nodes'][j]['name'] for j in sk['joints']]
bodyMesh=[i for i,m in enumerate(g['meshes']) if m['name'].startswith('Sphere')][0]
p=g['meshes'][bodyMesh]['primitives'][0]; A=p['attributes']
P=acc(A['POSITION']); N=acc(A['NORMAL']); UV=acc(A['TEXCOORD_0']); J=acc(A['JOINTS_0']); Wt=acc(A['WEIGHTS_0']).astype(np.float32); I=acc(p['indices']).ravel()
dom=J[np.arange(len(J)),Wt.argmax(1)]
arm=[names.index(n) for n in names if n[-2:] in ('_l','_r') and n.split('_')[0] in ('upperarm','lowerarm','hand','index','middle','ring','pinky','thumb')]
t=I.reshape(-1,3); kt=np.isin(dom,arm)[t].all(1); t=t[kt]
vs=np.unique(t); remap=-np.ones(len(P),np.int64); remap[vs]=np.arange(len(vs))
t=remap[t].astype(np.uint16)
Wt=Wt[vs]; Jv=J[vs].astype(np.int64)
# weights on bones outside the arm chains (clavicle, spine) move onto that side's upper arm
armset=np.zeros(len(names),bool); armset[arm]=True
up={'l':names.index('upperarm_l'),'r':names.index('upperarm_r')}
for k in range(len(Jv)):
    side='l' if P[vs[k],0]>0 else 'r'
    for c in range(4):
        if Wt[k,c]>0 and not armset[Jv[k,c]]: Jv[k,c]=up[side]
    # merge duplicate joints
    acc_={}
    for c in range(4): acc_[Jv[k,c]]=acc_.get(Jv[k,c],0)+Wt[k,c]
    items=sorted(acc_.items(),key=lambda x:-x[1])[:4]+[(0,0.0)]*(4-len(acc_))
    Jv[k]=[i for i,_ in items]; Wt[k]=[w for _,w in items]
Wt/=Wt.sum(1,keepdims=True)
J=np.zeros_like(J); J[vs]=Jv
attrs=dict(POSITION=P[vs].astype(np.float32),NORMAL=N[vs].astype(np.float32),TEXCOORD_0=UV[vs].astype(np.float32),JOINTS_0=J[vs].astype(np.uint16),WEIGHTS_0=Wt.astype(np.float32))
ibm=acc(sk['inverseBindMatrices']).astype(np.float32)
nm=Image.open(os.path.join(d,'T_Superhero_Male_Normal.png')).convert('RGB').resize((1024,1024),Image.LANCZOS)
b=io.BytesIO(); nm.save(b,'PNG',optimize=True); png=b.getvalue()
blob=bytearray(); views=[]; accs=[]
def push(data, target=None):
    while len(blob)%4: blob.append(0)
    off=len(blob); blob.extend(data); v={'buffer':0,'byteOffset':off,'byteLength':len(data)}
    if target: v['target']=target
    views.append(v); return len(views)-1
def addacc(arr,type_,target=None,minmax=False):
    ct={np.float32:5126,np.uint16:5123,np.uint32:5125}[arr.dtype.type]
    a={'bufferView':push(arr.tobytes(),target),'componentType':ct,'count':int(arr.shape[0]),'type':type_}
    if minmax: a['min']=arr.min(0).tolist(); a['max']=arr.max(0).tolist()
    accs.append(a); return len(accs)-1
newA={k:addacc(v,{1:'SCALAR',2:'VEC2',3:'VEC3',4:'VEC4'}[v.shape[1]],34962,k=='POSITION') for k,v in attrs.items()}
idx=addacc(t.ravel(),'SCALAR',34963)
ibmA=addacc(ibm,'MAT4')
img=push(png)
nodes=json.loads(json.dumps(g['nodes']))
for n in nodes:
    if 'mesh' in n:
        if n['mesh']==bodyMesh: n['mesh']=0; n['name']='Arms'
        else: n.pop('mesh'); n.pop('skin',None)
out_g={'asset':{'version':'2.0','generator':'hinge assetprep/cut.py','copyright':'Quaternius, CC0 1.0 (Universal Base Characters) - arms cut for HINGE'},
 'scene':0,'scenes':[{'nodes':g['scenes'][0]['nodes']}],'nodes':nodes,
 'meshes':[{'name':'Arms','primitives':[{'attributes':newA,'indices':idx,'material':0}]}],
 'materials':[{'name':'Arms','normalTexture':{'index':0},'pbrMetallicRoughness':{'metallicFactor':0,'roughnessFactor':0.6}}],
 'textures':[{'source':0,'sampler':0}],'samplers':[{'magFilter':9729,'minFilter':9987,'wrapS':10497,'wrapT':10497}],
 'images':[{'bufferView':img,'mimeType':'image/png','name':'T_Superhero_Male_Normal'}],
 'skins':[{'joints':sk['joints'],'inverseBindMatrices':ibmA,**({'skeleton':sk['skeleton']} if 'skeleton' in sk else {})}],
 'accessors':accs,'bufferViews':views,'buffers':[{'byteLength':0}]}
while len(blob)%4: blob.append(0)
out_g['buffers'][0]['byteLength']=len(blob)
js=json.dumps(out_g,separators=(',',':')).encode()
while len(js)%4: js+=b' '
with open(out,'wb') as f:
    f.write(struct.pack('<III',0x46546C67,2,12+8+len(js)+8+len(blob)))
    f.write(struct.pack('<II',len(js),0x4E4F534A)); f.write(js)
    f.write(struct.pack('<II',len(blob),0x004E4942)); f.write(blob)
print('tris',len(t),'verts',len(vs),'bytes',os.path.getsize(out))
