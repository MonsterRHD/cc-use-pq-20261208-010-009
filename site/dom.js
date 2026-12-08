export function node(tag,text='',attrs={}) {
  const element = document.createElement(tag);
  element.textContent = text;
  for (const [name,value] of Object.entries(attrs)) {
    if (value !== undefined) element.setAttribute(name,String(value));
  }
  return element;
}

export function button(text,id) {
  return node('button',text,{id,type:'button'});
}

export function selector(id,options,value) {
  const select = node('select','',{id});
  for (const [key,text] of options) {
    const option = node('option',text,{value:key});
    option.selected = key === value;
    select.append(option);
  }
  return select;
}

export function labelled(text,input) {
  const label = node('label',text);
  label.append(input);
  return label;
}

export async function json(url,options) {
  const response = await fetch(url,options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '服务暂不可用');
  return result;
}

export function post(url,value) {
  return json(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
}
