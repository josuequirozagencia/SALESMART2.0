# Fase A — El agente de IA como un asesor más

Fecha: 2026-12-25. Solo propuesta: no se modificó código.

## 1. Objetivo

El agente de IA pertenece a un departamento junto a los asesores, recibe su parte de los leads y los atiende como ellos. Los asesores y el agente se reparten el trabajo de forma equitativa.

## 2. Cómo funciona hoy

- El reparto de un departamento solo admite **personas** (igualitario, ponderado, por carga y tope diario).
- El agente se vincula a una **conexión**, no a un departamento, y **no recibe leads**.
- Contesta toda conversación sin asignar o «Por aceptar» de esa conexión hasta que una persona escribe. Es decir: aunque el lead ya se haya repartido a un asesor, la IA contesta primero.

## 3. Cómo quedaría

```
┌ Departamento «Ventas» › Integrantes ─────────────┐
│ Reparto: igualitario                             │
│ ☑ Ana           peso 1                           │
│ ☑ Carlos        peso 1                           │
│ ☑ Sofía (Agente IA) peso 1      recibe 1 de cada 3│
└──────────────────────────────────────────────────┘
```

- **El agente es un integrante:** tiene peso, se activa o desactiva y respeta el tope diario, igual que un asesor.
- **Lead para la IA:** la conversación queda a su nombre y la contesta ella.
- **Lead para un asesor:** la IA **no** contesta. Es de esa persona.
- **Pase a una persona:** cuando el cliente lo pide, la IA no sabe responder o toca cerrar la venta, el lead se reparte entre los asesores.
- **Intervenir:** un asesor puede tomar un chat de la IA, o pasarle uno de los suyos.
- **Cliente que vuelve:** regresa a quien lo tenía, persona o IA.
- **IA no disponible** (apagada, sin créditos o sin vínculo con esa conexión): no recibe leads y sus chats abiertos pasan a los asesores.
- **Solo cambian los departamentos donde agregues un agente.** Los demás siguen igual que hoy.

### Lo que la IA no puede hacer como asesor

- **Registrar ventas:** al cerrar, pasa el chat a una persona, que registra la venta. La venta queda a nombre de esa persona, con la participación de la IA anotada.
- **Agendar en «su» agenda personal:** si agenda, lo hace en una agenda compartida.

## 4. Cómo construirlo

| | (A) Perfil de equipo para el agente **(recomendado)** | (B) Campo aparte en la conversación |
|---|---|---|
| Idea | El agente tiene una ficha de integrante que no puede iniciar sesión | La conversación guarda «la atiende la IA» además del responsable |
| Ventaja | Reparto, cartera, transferencias, oportunidades y reportes funcionan como con cualquier asesor | No se crean usuarios que no son personas |
| Desventaja | Hay que excluirlo con cuidado de inicio de sesión, correos, avisos y cupo de usuarios del plan | Hoy todo asume que el responsable es una persona; habría que cambiar muchas partes y un olvido dejaría chats mal contados |

Con (A), el perfil del agente nunca puede entrar a la plataforma, no recibe correos ni notificaciones y se ve siempre marcado como «Agente IA».

## 5. Entregas

| Orden | Contenido | Migración |
|---|---|---|
| IA-1 | Agente como integrante del departamento, reparto, la IA contesta solo lo suyo, pase a un asesor y qué pasa si no está disponible | Sí |
| IA-2 | Marcas y filtro en el Inbox, tomar y transferir desde y hacia la IA | Posible |
| IA-3 | La IA en el reporte por asesor: leads recibidos, tiempos, citas, pases y ventas con participación | No o mínima |
| Después | Calificación de prospectos (ya propuesta): sirve para comparar a la IA con el equipo | Sí |

Un PR por fila, cada uno con tu OK para la migración y la fusión. Recomiendo probar primero en un solo departamento de un cliente.

## 6. Riesgos

- El reparto es equitativo en **número de leads**, no en resultados. Conviene empezar con un peso bajo para la IA y subirlo con datos.
- Si el asesor no responde, la IA ya no lo cubre por sí sola (ver decisión 1).
- Más leads para la IA significan más créditos gastados.
- No sé si hoy tus clientes tienen el agente atendiendo en vivo. Conviene confirmarlo antes del piloto.

## 7. Decisiones que necesito

1. **Si el lead le toca a un asesor, ¿la IA contesta mientras tanto?**
   - **(a) Recomendado:** no. Si tarda, la reasignación por falta de respuesta del departamento puede pasarlo a otro, incluida la IA.
   - (b) Sí, como hoy, hasta que el asesor escriba. El reparto deja de ser real.
2. **Cuando la IA pasa un lead a un asesor, ¿cuenta en la parte de ese asesor?**
   - **(a) Recomendado:** sí. Quien recibe un pase recibe un lead nuevo menos.
   - (b) No; los pases son adicionales.
3. **¿Hasta dónde atiende la IA sus leads?**
   - **(a) Recomendado:** hasta el final (incluye agendar) y pasa solo cuando hace falta.
   - (b) Solo hasta calificar, y luego pasa a un asesor.
4. **Orden.**
   - **(a) Recomendado:** esto primero y la calificación después.
   - (b) La calificación primero.
